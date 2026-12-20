import fs from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type * as B from "../src/bind.js";
import { commands, antigravity, AskAntigravity, agy_read_url, agy_web_search } from "../src/manifest.js";

function read(file: string) {
	try { return JSON.parse(fs.readFileSync(file, "utf8")) ?? {}; }
	catch { return {}; }
}

function flag(v: unknown, fallback = false) {
	if (typeof v === "object") return fallback;
	const value = String(v).trim().toLowerCase();
	return /^(1|on|true)$/.test(value) || (fallback && !/^(0|off|false)$/.test(value));
}

function catalog(raw: string) {
	const groups = new Map<string, string[]>();
	for (const line of raw.split("\n")) {
		const slug = line.trim().split(/\s+/)[0];
		if (!/^[a-z0-9][a-z0-9._]*-[a-z0-9._-]*$/i.test(slug) || slug.startsWith("gpt-oss-")) continue;
		const base = slug.replace(/-(xhigh|high|medium|low)$/, "");
		if (!groups.has(base)) groups.set(base, []);
		groups.get(base)!.push(slug);
	}
	const levels = ["low", "medium", "high", "xhigh"];
	function model(name: string, tiers: string[] = []) {
		const thinking: Record<string, null | string> = { off: null, minimal: null };
		for (const level of levels) if (!tiers.includes(level)) thinking[level] = null;
		if (tiers.includes("xhigh")) thinking.xhigh = "xhigh";
		return {
			id: name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/-$/, ""),
			name, api: "agy-bridge", label: "agy bridge", reasoning: !!tiers.length,
			thinkingLevelMap: tiers.length ? thinking : undefined, input: ["text", "image"] as ("text" | "image")[],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 1e6, maxTokens: 65536,
		};
	}
	if (!groups.size) return [
		...["gemini-helium", "gemini-4-hydrogen", "gemini-4-neon"].map(n => model(n, levels)),
		model("gemini-4-carbon", levels.slice(0, 3)), model("gemini-pro-orchestrator-neon"),
		model("gemini-pro-orchestrator"), model("claude-opus-5-5", levels.slice(0, 3)),
		model("claude-sonnet-5-5", levels.slice(0, 3)),
	];
	return [...groups].flatMap(([base, names]) => {
		const tiers = levels.filter(t => names.includes(base + "-" + t));
		return tiers.length > 1 && /^(gemini|claude)-/.test(base) ? [model(base, tiers)] : names.map(n => model(n));
	});
}

const globals = globalThis as Record<symbol, unknown>;
const slots = (globals[Symbol.for("agy.lazy.sessions")] ??= new Set()) as Set<B.Slot>;
let api: typeof B;
const load = async () => api ??= await import("../src/bind.js");
const streamSimple: B.BridgeStreamSimple = (...args) => {
	const source = load().then(m => m.dispatch(slots, args))
		.catch(async e => (await import("../src/runtime.js")).refusedStream(args[0], String(e)));
	type Stream = ReturnType<B.BridgeStreamSimple>;
	const proxy: Pick<Stream, keyof Stream> = {
		async *[Symbol.asyncIterator]() { yield* await source; },
		result: async () => (await source).result(),
		push: e => { void source.then(s => s.push(e)); },
		end: r => { void source.then(s => s.end(r)); },
	};
	return proxy as Stream;
};

function lazy(draw: () => B.Component | undefined, redraw?: () => void): B.Component {
	let view = api && draw();
	if (view) return view;
	if (!api) void load().then(() => { view = draw(); redraw?.(); }).catch(() => {});
	return { render: w => view?.render(w) ?? [], invalidate: () => view?.invalidate() };
}

export default async function extension(pi: B.ExtensionAPI) {
	globals[Symbol.for("pi-antigravity-bridge:active")] = true;
	const env = process.env;
	const home = homedir();
	const agent = env.PI_CODING_AGENT_DIR || join(home, ".pi", "agent");
	const dir = join(agent.replace(process.platform === "win32" ? /^~(?=[\\/]|$)/ : /^~(?=\/|$)/, () => home), "antigravity-bridge");
	const file = join(dir, "config.json");
	const config = read(file);
	const tool = (v: string | undefined, f: unknown, d: boolean) => v == null ? flag(f, d) : /^(on|1|true)$/i.test(v);
	const ask = tool(env.AGY_ASK_TOOL, config.askTool, true);
	const legacy = config.engine === undefined && fs.existsSync(file);
	const engine = /^stream-json$/i.test(env.AGY_ENGINE ?? config.engine ?? (legacy ? "stream-json" : "")) ? "stream-json" : "acp";
	const leanAgent = engine === "acp" && flag(env.AGY_ACP_LEAN_AGENT_OPT_IN ?? config.acp?.leanAgentOptIn);
	const cache = read(join(dir, "models-cache.json"));
	const raw = typeof cache.raw === "string" && typeof cache.savedAt === "number" ? cache.raw : "";
	let slot: B.Slot;
	const get = async () => (await load()).connect(slot);

	pi.registerProvider("antigravity", {
		name: "Antigravity (agy)", baseUrl: "agy-bridge://antigravity", apiKey: "not-used",
		api: "agy-bridge", models: catalog(raw), streamSimple,
	});
	pi.on("session_start", async (event, ctx) => {
		if (!slots.has(slot)) {
			slot = { event, ctx, pi, raw, engine, leanAgent, ask };
			slots.add(slot);
		} else Object.assign(slot, { event, ctx });
		const realm = globals[Symbol.for("pi-antigravity-bridge.runtime")] as B.BridgeRealm | undefined;
		if (realm && event.reason === "fork") await (await load()).restoreFork(slot);
		else if (realm) realm.clearForkFor(ctx.sessionManager?.getSessionFile?.() ?? "");
		await slot.live?.runtime?.emit("session_start", event, ctx);
	});
	pi.on("session_shutdown", async (e, ctx) => {
		if (slots.delete(slot)) await slot.live?.shutdown(e, ctx);
	});
	pi.on("before_agent_start", async (_, ctx) => {
		if (!slot || slot.live?.runtime || ctx.model?.provider !== "antigravity") return;
		const mode = env.AGY_APPROVALS ?? read(file).approvals?.gateMode;
		if (!/^off$/i.test(mode)) await (await load()).beforeTurn(slot, mode);
	});
	pi.on("session_before_compact", async (e, c) => (await get()).compact(e, c));
	pi.on("session_before_tree", async e => (await get()).member.claim(e.signal));
	const on = pi.on as B.Forward;
	for (const name of ["model_select", "session_before_fork", "session_compact", "agent_start", "agent_end", "message_update", "message_end"] as const) {
		on(name, (e, c) => {
			if (name === "model_select" && slot) slot.ctx = c;
			return slot?.live?.runtime?.emit(name, e, c);
		});
	}
	for (const [name, description] of Object.entries(commands)) {
		pi.registerCommand(name, { description, handler: async (a, c) => (await get()).command(name, a, c) });
	}
	pi.registerTool({
		...antigravity, exposure: "model-only", prepareLoadout: () => ({ hiddenDeclarations: ["antigravity"] }),
		async execute(_, { key }) {
			const text = slot?.live?.runtime?.replay.take(key) ?? `(no recorded output for ${key})`;
			return { content: [{ type: "text", text }], details: { replay: true } };
		},
	});
	if (ask) pi.registerTool<typeof AskAntigravity.parameters, B.AgyDetails>({
		...AskAntigravity,
		execute: async (...a) => (await get()).ask.execute(...a),
		renderCall: (...a) => lazy(() => slot && api.connect(slot).ask.renderCall(...a), a[2]?.invalidate),
		renderResult: (...a) => lazy(() => slot && api.connect(slot).ask.renderResult(...a), a[3]?.invalidate),
	});
	if (tool(env.AGY_WEB_TOOLS, config.webTools, false)) {
		pi.registerTool({ ...agy_read_url, execute: async (i, p, s) => (await get()).web.agy_read_url.execute(i, p, s) });
		pi.registerTool({ ...agy_web_search, execute: async (i, p, s) => (await get()).web.agy_web_search.execute(i, p, s) });
	}
	if (engine === "acp") {
		pi.registerEntryRenderer<B.NativeDisplayEvent>("agy-native-event", (...a) => lazy(() => api.native(...a)));
		pi.registerEntryRenderer<B.PollRunData>("agy-poll-run", (...a) => lazy(() => api.poll(...a)));
	}
}
