import path from "node:path";
import type { EntryRenderer, ExtensionAPI, ExtensionContext, ExtensionEvent, ExtensionCommandContext, SessionStartEvent, SessionShutdownEvent, SessionBeforeCompactEvent } from "@earendil-works/pi-coding-agent";
import { createAskHandlers } from "./ask-shell.js";
import { createWebTools } from "./web-shell.js";
import { entriesFromRaw, FALLBACK_MODELS } from "./model-catalog.js";
import { loadText, renderText } from "./lazy-text.js";
import type { PollRunData } from "./poll-fold.js";
import type { NativeDisplayEvent } from "./provider.js";
import { bridgeRealm, deferredStream, liveSessionId, refusedStream, type BridgeStreamSimple } from "./runtime.js";

export type { ExtensionAPI };
export type Forward = <K extends ExtensionEvent["type"]>(
	name: K,
	handler: (event: Extract<ExtensionEvent, { type: K }>, ctx: ExtensionContext) => unknown,
) => void;
export type { Component } from "@earendil-works/pi-tui";
export type { AgyDetails } from "./ask-tool.js";
export type { BridgeStreamSimple, BridgeRealm } from "./runtime.js";
export type { PollRunData, NativeDisplayEvent };
type Runtime = Awaited<ReturnType<typeof import("./activate.js").createRuntime>>;

export interface Slot {
	pi: ExtensionAPI;
	event: SessionStartEvent;
	ctx: ExtensionContext;
	raw: string;
	engine: "acp" | "stream-json";
	leanAgent: boolean;
	ask: boolean;
	live?: ReturnType<typeof create>;
}

export async function beforeTurn(slot: Slot, mode: unknown) {
	if (!/^(shadow|dedicated)$/i.test(String(mode))) {
		const { detectPermissionGateExtensions } = await import("./approval-detect.js");
		if (!detectPermissionGateExtensions().length) return;
	}
	await connect(slot).activate();
}

export function connect(slot: Slot) {
	return slot.live ??= create(slot);
}

export function dispatch(slots: Set<Slot>, args: Parameters<BridgeStreamSimple>) {
	for (const slot of slots) connect(slot);
	return bridgeRealm().streamSimple(...args);
}

export async function restoreFork(slot: Slot) {
	const { event, ctx, engine, leanAgent } = slot;
	const realm = bridgeRealm();
	try {
		const sm = ctx.sessionManager;
		if (event.reason === "fork" && event.previousSessionFile) {
			const count = sm.getBranch?.().length ?? sm.getEntries().length;
			const { record, miss } = realm.consumeFork(event.previousSessionFile, count);
			if (record) {
				const { sessionKey } = await import("./session-key.js");
				const store = await realm.store();
				const key = sessionKey({ sessionId: liveSessionId(sm) }, ctx.cwd, engine, leanAgent);
				store.set(key, record);
				await store.flush();
			} else if (miss) {
				slot.live?.runtime?.log("session-fork-miss", { reason: miss, entryCount: count }, "warn");
			}
		}
	} catch (error) {
		console.error("[antigravity-bridge] session fork binding failed", error);
	}
}

function create(slot: Slot) {
	const { pi, raw, engine, leanAgent } = slot;
	const discovered = entriesFromRaw(raw);
	const usingFallback = discovered.length === 0;
	const entries = usingFallback ? FALLBACK_MODELS : discovered;
	const realm = bridgeRealm();
	let runtime: Runtime | undefined;
	let pending: Promise<Runtime> | undefined;

	async function start(): Promise<Runtime> {
		const { event, ctx } = slot;
		const [{ createRuntime }, { loadModelCatalogRaw }] = await Promise.all([
			import("./activate.js"),
			import("./models.js"),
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

	const member = realm.join({
		sessionId: () => liveSessionId(slot.ctx.sessionManager),
		streamSimple,
		hasActiveTurn: () => runtime?.hasActiveTurn() ?? false,
		conversationId: () => runtime?.conversationId(),
	});
	const catalog = raw || entries.flatMap((e) => e.efforts?.map((tier) => `${e.full}-${tier}`) ?? [e.full]).join("\n");
	const ask = createAskHandlers(pi, catalog, (...args) => runtime?.log(...args), activate);
	const web = createWebTools();

	async function command(name: string, args: string, ctx: ExtensionCommandContext) {
		const instance = await activate();
		if (name === "agy") return instance.command.handler(args, ctx);
		if (name === "agy-stop") {
			if (!slot.ask) return ctx.ui.notify("AskAntigravity is disabled. No runs to stop.", "info");
			return ask.stop.handler(args, ctx);
		}
		const { fetchAgyAccount, formatAgyAccountLine } = await import("./account.js");
		ctx.ui.notify(formatAgyAccountLine(await fetchAgyAccount(process.env.AGY_BIN || "agy")), "info");
	}

	async function compact(event: SessionBeforeCompactEvent, ctx: ExtensionContext) {
		member.claim(event.signal);
		try {
			// Native ACP activity lives only in display entries the summarizer
			// never sees; fileOps is what carries it into the summary (#32).
			// Older peer builds may omit branchEntries despite the type (#32).
			const { collectNativeFileOps } = await import("./native-fileops.js");
			collectNativeFileOps(event.branchEntries ?? [], event.preparation.fileOps);
		} catch (err) {
			runtime?.log("native-fileops-error", { error: err instanceof Error ? err.message : String(err) }, "warn");
		}
		return runtime?.emit("session_before_compact", event, ctx);
	}

	async function shutdown(event: SessionShutdownEvent, ctx: ExtensionContext) {
		try {
			await pending?.catch(() => {});
			await runtime?.emit("session_shutdown", event, ctx);
		} finally {
			try {
				await ask.shutdown();
			} finally {
				await member.leave();
			}
		}
	}

	return {
		get runtime() { return runtime; },
		activate, command, compact, shutdown, member,
		ask: ask.tool, web,
	};
}

export const native: EntryRenderer<NativeDisplayEvent> = (entry, { expanded }, theme) => {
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
};

export const poll: EntryRenderer<PollRunData> = (entry, { expanded }, theme) => {
	const run = entry.data;
	const count = run?.count ?? 0;
	const label = `Poll ${run?.target ?? "bridge call"} (x${count}${run?.state === "failed" ? ", failed" : ""})`;
	const lines = [`♊︎ ${theme.fg("toolTitle", "bridge_poll_result")} ${theme.fg("muted", label)}`];
	if (expanded && run) {
		const time = (iso: string): string => new Date(iso).toLocaleTimeString();
		lines.push(theme.fg("dim", `${count} ${count === 1 ? "poll" : "polls"}, ${time(run.firstAt)} → ${time(run.lastAt)}`));
	}
	return renderText(lines.join("\n"));
};
