import { expect, test, vi } from "vitest";
import { probeModel, startSession } from "./helpers/gate-session.js";

const observed = vi.hoisted(() => ({ loaded: new Set<string>(), starts: 0, probes: 0, fail: false }));

vi.mock("@earendil-works/pi-ai", async (original) => {
	observed.loaded.add("pi-ai");
	return original();
});
vi.mock("@earendil-works/pi-tui", async (original) => {
	observed.loaded.add("pi-tui");
	return original();
});
vi.mock("@earendil-works/pi-coding-agent", async (original) => {
	observed.loaded.add("pi-coding-agent");
	return original();
});
vi.mock("@estebanforge/pi-ask-shared", async (original) => {
	observed.loaded.add("@estebanforge/pi-ask-shared");
	return original();
});
vi.mock("../src/bind.js", async (original) => {
	observed.loaded.add("bindings");
	return original();
});
vi.mock("../src/config.js", async (original) => {
	observed.loaded.add("config");
	return original();
});
vi.mock("../src/runtime.js", async (original) => {
	observed.loaded.add("runtime");
	return original();
});
vi.mock("../src/model-catalog.js", async (original) => {
	observed.loaded.add("model-catalog");
	return original();
});
vi.mock("../src/ask-shell.js", async (original) => {
	observed.loaded.add("ask-shell");
	return original();
});
vi.mock("../src/web-shell.js", async (original) => {
	observed.loaded.add("web-shell");
	return original();
});
vi.mock("../src/lazy-text.js", async (original) => {
	observed.loaded.add("lazy-text");
	return original();
});
vi.mock("../src/ask-registration.js", async (original) => {
	observed.loaded.add("../src/ask-registration.js");
	return original();
});
vi.mock("../src/web-tools.js", async (original) => {
	observed.loaded.add("../src/web-tools.js");
	return original();
});
vi.mock("../src/models.js", async (original) => {
	observed.loaded.add("models");
	return original();
});
vi.mock("../src/daily-log.js", async (original) => {
	observed.loaded.add("daily-log");
	return original();
});
vi.mock("../src/native-fileops.js", async (original) => {
	observed.loaded.add("native-fileops");
	return original();
});
vi.mock("../src/mcp-registration.js", async (original) => {
	observed.loaded.add("mcp-registration");
	return original();
});
vi.mock("../src/activate.js", async (original) => {
	observed.loaded.add("activate");
	return original();
});
vi.mock("../src/ask-tool.js", async (original) => {
	observed.loaded.add("ask execution");
	return original();
});
vi.mock("typebox", async (original) => {
	observed.loaded.add("typebox");
	return original();
});
vi.mock("zod", async (original) => {
	observed.loaded.add("zod");
	return original();
});
vi.mock("@modelcontextprotocol/sdk/server/index.js", async (original) => {
	observed.loaded.add("@modelcontextprotocol/sdk/server/index.js");
	return original();
});
vi.mock("../src/acp/driver.js", async (original) => {
	observed.loaded.add("../src/acp/driver.js");
	return original();
});
vi.mock("../src/provider.js", async (original) => {
	observed.loaded.add("../src/provider.js");
	return original();
});
vi.mock("../src/sessions.js", async (original) => {
	observed.loaded.add("../src/sessions.js");
	return original();
});
vi.mock("@estebanforge/pi-tui-dialogs", async (original) => {
	observed.loaded.add("@estebanforge/pi-tui-dialogs");
	return original();
});
vi.mock("../src/mcp-server.js", async (original) => {
	observed.loaded.add("mcp");
	const actual = await original<typeof import("../src/mcp-server.js")>();
	return {
		...actual,
		startMcpServer: (...args: Parameters<typeof actual.startMcpServer>) => {
			observed.starts++;
			if (observed.fail) throw new Error("injected MCP startup failure");
			return actual.startMcpServer(...args);
		},
	};
});
vi.mock("node:child_process", async (original) => {
	const actual = await original<typeof import("node:child_process")>();
	return {
		...actual,
		spawn: vi.fn(actual.spawn).mockImplementation((...args) => {
			observed.probes++;
			return actual.spawn(...args);
		}),
	};
});

test("startup and selection stay cold even with Antigravity as the default", async () => {
	for (const provider of ["openai-codex", "antigravity"]) {
		const session = await startSession({ engine: "acp", webTools: true }, {}, provider);
		try {
			expect(session.tools.has("agy_web_search")).toBe(true);
			expect(session.tools.has("AskAntigravity")).toBe(true);
			if (provider === "openai-codex") await session.beforeTurn();
			await session.select();
		} finally {
			await session.shutdown();
		}
		expect([...observed.loaded]).toEqual([]);
		expect(observed.starts).toBe(0);
		expect(observed.probes).toBe(0);
	}
});

test("first stream and concurrent command share activation", async () => {
	const session = await startSession({ engine: "acp", approvals: { gateMode: "off" } }, {}, "antigravity");
	try {
		expect([...observed.loaded]).toEqual([]);
		expect(observed.starts).toBe(0);
		expect(observed.probes).toBe(0);
		expect(session.providerDef?.streamSimple).toBeTypeOf("function");
		expect([...session.commands.keys()].sort()).toEqual(["agy", "agy-stop", "google-account"]);
		await session.beforeTurn();
		expect([...observed.loaded]).toEqual([]);
		const { normalizeContext } = await import("@earendil-works/pi-ai");
		const stream = session.providerDef!.streamSimple!(probeModel, normalizeContext({ messages: [] }));
		const [result] = await Promise.all([stream.result(), session.commands.get("agy")!()]);
		expect(result.provider).toBe("antigravity");
		expect(observed.starts).toBe(1);
		expect(observed.loaded.has("@modelcontextprotocol/sdk/server/index.js")).toBe(true);
		expect(observed.loaded.has("../src/acp/driver.js")).toBe(true);
		expect(observed.probes).toBeGreaterThan(0);
	} finally {
		await session.shutdown();
	}
});

test("/agy-stop activates the bridge even when delegation is disabled", async () => {
	const session = await startSession({ askTool: false }, {}, "openai-codex");
	const starts = observed.starts;
	try {
		expect(session.tools.has("AskAntigravity")).toBe(false);
		await session.commands.get("agy-stop")!();
		expect(observed.starts).toBe(starts + 1);
	} finally {
		await session.shutdown();
	}
});

test("a failed cold stream reports the error and the next activation retries", async () => {
	const session = await startSession({ engine: "acp" }, {}, "openai-codex");
	const starts = observed.starts;
	try {
		const { normalizeContext } = await import("@earendil-works/pi-ai");
		observed.fail = true;
		const stream = session.providerDef!.streamSimple!(probeModel, normalizeContext({ messages: [] }));
		const result = await stream.result();
		expect(result.stopReason).toBe("error");
		expect(result.errorMessage).toContain("injected MCP startup failure");
		observed.fail = false;
		await session.commands.get("agy")!();
		expect(observed.starts).toBe(starts + 2);
	} finally {
		observed.fail = false;
		await session.shutdown();
	}
});

test("AskAntigravity advertises the same limits and background behavior as the runtime", async () => {
	const session = await startSession({}, {});
	try {
		const { backgroundFlagText, MAX_TIMEOUT_MINUTES } = await import("@estebanforge/pi-ask-shared");
		const schema = session.tools.get("AskAntigravity")!.parameters;
		expect(schema.properties.background.description).toBe(backgroundFlagText("conversationId"));
		expect(schema.properties.timeoutMinutes.description).toContain(`at most ${MAX_TIMEOUT_MINUTES}.`);
	} finally {
		await session.shutdown();
	}
});

test("an ungated AskAntigravity call activates a cold session", async () => {
	const session = await startSession({ approvals: { gateMode: "off" } }, {}, "openai-codex");
	const starts = observed.starts;
	try {
		await session.tools.get("AskAntigravity")!.execute("t1", { prompt: "test", timeoutMinutes: 0 }, undefined, undefined, { cwd: session.cwd } as never);
		expect(observed.starts).toBe(starts + 1);
	} finally {
		await session.shutdown();
	}
});

test.each([
	"",
	"Available models\n--invalid-token\ngpt-oss-hide\n",
	"gemini-3.8-flash-high Label\ngemini-3.8-flash-low\nclaude-new-xhigh\nclaude-new-medium\nfixed-one-high\nfixed-one-low\ngemini-new-low",
])("the startup picker matches the runtime catalog for %j", async (raw) => {
	const { entriesFromRaw, FALLBACK_MODELS, toPiModel } = await import("../src/model-catalog.js");
	const entries = entriesFromRaw(raw);
	const expected = (entries.length ? entries : FALLBACK_MODELS).map(entry => {
		const { provider, baseUrl, ...model } = toPiModel(entry, ["text", "image"]);
		return model;
	});
	const session = await startSession({}, {}, "antigravity", raw);
	try {
		expect(session.providerDef?.models).toEqual(expected);
	} finally {
		await session.shutdown();
	}
});

test.each(["agy", "agy-stop", "google-account"])("/%s can activate a cold session without a model switch", async (command) => {
	const starts = observed.starts;
	const session = await startSession({ engine: "acp" }, {}, "claude-bridge");
	try {
		expect(observed.starts).toBe(starts);
		await session.commands.get(command)!();
		expect(observed.starts).toBe(starts + 1);
	} finally {
		await session.shutdown();
	}
});
