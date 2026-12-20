import path from "node:path";
import type { ExtensionAPI, ExtensionContext, SessionStartEvent } from "@earendil-works/pi-coding-agent";
import { loadText, renderText } from "../src/lazy-text.js";
import { loadConfig } from "../src/config.js";
import { entriesFromRaw, FALLBACK_MODELS, readModelsCache, toPiModel } from "../src/model-catalog.js";
import type { PollRunData } from "../src/poll-fold.js";
import type { NativeDisplayEvent } from "../src/provider.js";
import { bridgeRealm, deferredStream, liveSessionId, refusedStream, type BridgeStreamSimple, type RealmSession } from "../src/runtime.js";

type Runtime = Awaited<ReturnType<typeof import("../src/activate.js").createRuntime>>;

export default async function (pi: ExtensionAPI): Promise<void> {
	// Claim the AskAntigravity tool for this process. pi-ask-antigravity (if also
	// installed) checks this in-process flag OR the bridge's package.json on disk
	// and defers. See that extension's isBridgeInstalled().
	(globalThis as Record<symbol, unknown>)[Symbol.for("pi-antigravity-bridge:active")] = true;

	const config = loadConfig();
	const engine = config.engine;
	const leanAgent = engine === "acp" && config.acp.leanAgentOptIn;
	const raw = readModelsCache()?.raw ?? "";
	const discovered = entriesFromRaw(raw);
	const usingFallback = discovered.length === 0;
	const entries = usingFallback ? FALLBACK_MODELS : discovered;
	const models = entries.map((entry) => toPiModel(entry, ["text", "image"]));
	const realm = bridgeRealm();
	let session: { event: SessionStartEvent; ctx: ExtensionContext; member: RealmSession } | undefined;
	let runtime: Runtime | undefined;
	let pending: Promise<Runtime> | undefined;

	async function start(): Promise<Runtime> {
		if (!session) throw new Error("Antigravity bridge: no live session");
		const { event, ctx, member } = session;
		const [{ createRuntime }, { loadModelCatalogRaw }] = await Promise.all([
			import("../src/activate.js"),
			import("../src/models.js"),
			loadText(),
		]);
		const instance = await createRuntime(pi, member, entries, usingFallback, engine, leanAgent);
		try {
			await instance.emit("session_start", event, ctx);
		} catch (error) {
			await instance.emit("session_shutdown", { type: "session_shutdown", reason: "reload" }, ctx);
			throw error;
		}
		void loadModelCatalogRaw(process.env.AGY_BIN || "agy").catch(() => {});
		runtime = instance;
		return instance;
	}

	function activate(): Promise<Runtime> {
		return pending ??= start().catch((error) => {
			pending = undefined;
			throw error;
		});
	}

	const streamSimple: BridgeStreamSimple = (model, context, options) => {
		if (runtime) return runtime.streamSimple(model, context, options);
		return deferredStream(activate()
			.then((instance) => instance.streamSimple(model, context, options))
			.catch((error) => refusedStream(model, String(error))));
	};

	pi.registerProvider("antigravity", {
		name: "Antigravity (agy)",
		baseUrl: "agy-bridge://antigravity",
		apiKey: "not-used",
		api: "agy-bridge",
		models: models.map((m) => ({
			id: m.id,
			name: m.name,
			api: m.api,
			label: m.label,
			reasoning: m.reasoning,
			thinkingLevelMap: m.thinkingLevelMap,
			input: m.input,
			cost: m.cost,
			contextWindow: m.contextWindow,
			maxTokens: m.maxTokens,
		})),
		// pi-ai's provider registry is process-global and every session's factory
		// call registers again: register the realm's stable dispatcher so each
		// call routes to its own session's streamSimple.
		streamSimple: realm.streamSimple,
	});

	pi.on("session_start", async (event, ctx) => {
		const member = session?.member ?? realm.join({
			sessionId: () => liveSessionId(session?.ctx.sessionManager),
			streamSimple,
			hasActiveTurn: () => runtime?.hasActiveTurn() ?? false,
			conversationId: () => runtime?.conversationId(),
		});
		session = { event, ctx, member };
		try {
			const sm = ctx.sessionManager;
			if (event.reason !== "fork") {
				const file = sm.getSessionFile?.();
				if (file) realm.clearForkFor(file);
			} else if (event.previousSessionFile) {
				const count = sm.getBranch?.().length ?? sm.getEntries().length;
				const { record, miss } = realm.consumeFork(event.previousSessionFile, count);
				if (record) {
					const { sessionKey } = await import("../src/session-key.js");
					const store = await realm.store();
					const key = sessionKey({ sessionId: liveSessionId(sm) }, ctx.cwd, engine, leanAgent);
					store.set(key, record);
					await store.flush();
				} else if (miss) {
					runtime?.log("session-fork-miss", { reason: miss, entryCount: count }, "warn");
				}
			}
		} catch (error) {
			console.error("[antigravity-bridge] session fork binding failed", error);
		}
		await runtime?.emit("session_start", event, ctx);
	});
	pi.on("model_select", async (event, ctx) => {
		if (session) session.ctx = ctx;
		await runtime?.emit("model_select", event, ctx);
	});
	pi.on("before_agent_start", async (_event, ctx) => {
		if (runtime || !session || ctx.model?.provider !== "antigravity") return;
		const mode = loadConfig().approvals.gateMode;
		if (mode === "off") return;
		if (mode === "auto") {
			const { detectPermissionGateExtensions } = await import("../src/approval-detect.js");
			if (!detectPermissionGateExtensions().length) return;
		}
		await activate();
	});
	pi.on("session_before_tree", (event) => session?.member.claim(event.signal));
	pi.on("session_before_compact", async (event, ctx) => {
		session?.member.claim(event.signal);
		try {
			// Native ACP activity lives only in display entries the summarizer
			// never sees; fileOps is what carries it into the summary (#32).
			// Older peer builds may omit branchEntries despite the type (#32).
			const { collectNativeFileOps } = await import("../src/native-fileops.js");
			collectNativeFileOps(event.branchEntries ?? [], event.preparation.fileOps);
		} catch (err) {
			runtime?.log("native-fileops-error", { error: err instanceof Error ? err.message : String(err) }, "warn");
		}
		return runtime?.emit("session_before_compact", event, ctx);
	});
	pi.on("session_before_fork", (event, ctx) => runtime?.emit("session_before_fork", event, ctx));
	pi.on("session_compact", (event, ctx) => runtime?.emit("session_compact", event, ctx));
	pi.on("agent_start", (event, ctx) => runtime?.emit("agent_start", event, ctx));
	pi.on("agent_end", (event, ctx) => runtime?.emit("agent_end", event, ctx));
	pi.on("message_update", (event, ctx) => runtime?.emit("message_update", event, ctx));
	pi.on("message_end", (event, ctx) => runtime?.emit("message_end", event, ctx));
	pi.on("session_shutdown", async (event, ctx) => {
		const member = session?.member;
		session = undefined;
		try {
			await pending?.catch(() => {});
			await runtime?.emit("session_shutdown", event, ctx);
		} finally {
			runtime = undefined;
			pending = undefined;
			await member?.leave();
		}
	});

	pi.registerCommand("agy", {
		description:
			"Antigravity provider: doctor (health + settings), settings picker, clear sessions. Usage: /agy [doctor|auth|auth-manual|engine stream-json|acp|mode plan|accept-edits|readonly on|off|permissions on|off|ask on|off|model <alias>|thinking low|medium|high|xhigh|agent <name|off>|subagents|quota|artifacts [open <n|name>]|tasks [tail <id>]|bridge all|mcp|codemode|none|tools [hide|show <name>|reset]|web on|off|digest on|off|system-prompt on|off|timeout <1-1440|off>|patch-cleanup|clear]",
		handler: async (args, ctx) => (await activate()).command.handler(args, ctx),
	});
	pi.registerCommand("google-account", {
		description: "Show the Google account and subscription used by Antigravity.",
		handler: async (_args, ctx) => {
			await activate();
			const { fetchAgyAccount, formatAgyAccountLine } = await import("../src/account.js");
			ctx.ui.notify(formatAgyAccountLine(await fetchAgyAccount(process.env.AGY_BIN || "agy")), "info");
		},
	});

	if (config.askTool) {
		const { registerAskAntigravityTool } = await import("../src/ask-shell.js");
		const catalog = raw || entries.flatMap((e) => e.efforts?.map((tier) => `${e.full}-${tier}`) ?? [e.full]).join("\n");
		await registerAskAntigravityTool(pi, catalog, (...args) => runtime?.log(...args), activate);
	} else {
		pi.registerCommand("agy-stop", {
			description: "Stop a background AskAntigravity run.",
			handler: async (_args, ctx) => {
				await activate();
				ctx.ui.notify("AskAntigravity is disabled. No runs to stop.", "info");
			},
		});
	}
	if (config.webTools) {
		const { registerWebTools } = await import("../src/web-shell.js");
		registerWebTools(pi);
	}

	// Display-only wrapper tool: the provider emits mutating agy steps as
	// toolCalls against it (never re-executed - execute() replays the output
	// agy already recorded). Empty description on purpose: no model should
	// call it, it exists so pi renders proper toolCall/toolResult cards.
	// It must stay active, since pi executes only active tools and the
	// provider's emitted calls would otherwise fail "not found", but
	// prepareLoadout leaves its declaration out of every model request and
	// model-only exposure keeps it out of codemode's callable catalog.
	pi.registerTool({
		name: "antigravity",
		label: "Antigravity",
		description: "",
		exposure: "model-only",
		prepareLoadout: () => ({ hiddenDeclarations: ["antigravity"] }),
		parameters: {
			type: "object",
			required: ["tool", "key"],
			properties: {
				tool: {
					type: "string",
					description: "agy tool name that produced this step.",
				},
				key: {
					type: "string",
					description: "Internal replay key. Do not fabricate.",
				},
			},
		} as const,
		execute: async (_toolCallId, params) => {
			const key = (params as { key?: string }).key ?? "";
			const output = runtime?.replay.take(key) ?? `(no recorded output for ${key})`;
			return { content: [{ type: "text", text: output }], details: { replay: true } };
		},
	});

	// ACP tool activity is display-only: durable Pi entries with native-looking
	// titles and optional diffs. Unlike a synthetic Pi toolCall this does not
	// re-execute edits, park the turn, or add tool results to model context.
	if (engine === "acp") {
		pi.registerEntryRenderer<NativeDisplayEvent>("agy-native-event", (entry, { expanded }, theme) => {
			const event = entry.data;
			// Collapsed detail: most-specific signal wins (path, command, agy's own
			// display text). The name is NOT a fallback here - it rendered "ls ls"
			// duplication whenever the event carried neither path nor command.
			const firstLine = (value: string | undefined): string | undefined => value?.split(/\r?\n/, 1)[0].trim() || undefined;
			const detail = event?.path ? path.basename(event.path) : firstLine(event?.query) ?? firstLine(event?.command) ?? firstLine(event?.output);
			const status = event?.status === "failed" ? theme.fg("error", "✗") : theme.fg("success", "✓");
			const lines = [`${status} ${theme.fg("toolTitle", event?.name ?? "Antigravity")}${detail ? ` ${theme.fg("muted", detail.slice(0, 160))}` : ""}`];
			if (expanded) {
				if (event?.path) lines.push(theme.fg("dim", event.path));
				if (event?.diff) {
					for (const line of event.diff.split("\n")) {
						const color = line.startsWith("+") ? "toolDiffAdded" : line.startsWith("-") ? "toolDiffRemoved" : "toolDiffContext";
						lines.push(theme.fg(color, line));
					}
				}
				if (event?.output && (!event.diff || event.status === "failed")) lines.push(theme.fg("toolOutput", event.output));
			}
			return renderText(lines.join("\n"));
		});
		// Collapsed poll runs: one ♊︎-marked counted line per consecutive poll
		// burst instead of one entry per poll.
		pi.registerEntryRenderer<PollRunData>("agy-poll-run", (entry, { expanded }, theme) => {
			const run = entry.data;
			const count = run?.count ?? 0;
			const label = `Poll ${run?.target ?? "bridge call"} (x${count}${run?.state === "failed" ? ", failed" : ""})`;
			const lines = [`♊︎ ${theme.fg("toolTitle", "bridge_poll_result")} ${theme.fg("muted", label)}`];
			if (expanded && run) {
				const time = (iso: string): string => new Date(iso).toLocaleTimeString();
				lines.push(theme.fg("dim", `${count} ${count === 1 ? "poll" : "polls"}, ${time(run.firstAt)} → ${time(run.lastAt)}`));
			}
			return renderText(lines.join("\n"));
		});
	}
}
