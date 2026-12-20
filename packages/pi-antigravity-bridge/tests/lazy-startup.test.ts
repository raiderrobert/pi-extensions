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

test("a different provider needs no CLI, ACP, dialogs, sessions or MCP until selected", async () => {
	const session = await startSession({ engine: "acp" }, {}, "openai-codex");
	try {
		expect([...observed.loaded]).toEqual([]);
		expect(observed.starts).toBe(0);
		expect(observed.probes).toBe(0);
		expect(session.providerDef?.streamSimple).toBeTypeOf("function");
		expect([...session.commands.keys()].sort()).toEqual(["agy", "agy-stop", "google-account"]);
		await Promise.all([session.select(), session.select()]);
		expect(observed.starts).toBe(1);
		expect(observed.loaded.has("@modelcontextprotocol/sdk/server/index.js")).toBe(true);
		expect(observed.loaded.has("../src/acp/driver.js")).toBe(true);
		expect(observed.probes).toBeGreaterThan(0);
	} finally {
		await session.shutdown();
	}
});

test("stopping a nonexistent run does not start the bridge when delegation is disabled", async () => {
	const session = await startSession({ askTool: false }, {}, "openai-codex");
	const starts = observed.starts;
	try {
		expect(session.tools.has("AskAntigravity")).toBe(false);
		await session.commands.get("agy-stop")!();
		expect(observed.starts).toBe(starts);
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
		await session.select();
		expect(observed.starts).toBe(starts + 2);
	} finally {
		observed.fail = false;
		await session.shutdown();
	}
});

test("/agy can activate a cold session without a model switch", async () => {
	const starts = observed.starts;
	const session = await startSession({ engine: "acp" }, {}, "claude-bridge");
	try {
		expect(observed.starts).toBe(starts);
		await session.commands.get("agy")!();
		expect(observed.starts).toBe(starts + 1);
	} finally {
		await session.shutdown();
	}
});
