import type { ExtensionAPI, ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { WebRunOptions } from "./web-tools.js";
import { logsDir } from "./config.js";

const MAX_QUERY_CHARS = 2000;

import { agy_web_search, agy_read_url } from "./manifest.js";

const toolText = (text: string) => ({ content: [{ type: "text" as const, text }], details: {} });
const toolError = (text: string) => ({ content: [{ type: "text" as const, text }], isError: true as const, details: {} });

/** Register agy_web_search + agy_read_url. Call only when config.webTools is
 *  on - registration is the opt-in. */
export function registerWebTools(pi: ExtensionAPI, opts?: Parameters<typeof createWebTools>[0]): void {
	const tools = createWebTools(opts);
	pi.registerTool(tools.agy_web_search);
	pi.registerTool(tools.agy_read_url);
}

export function createWebTools(
	opts: { bin?: string; cwd?: string; timeoutMs?: number; log?: WebRunOptions["log"] } = {},
) {
	let runner: Promise<typeof import("./web-tools.js").runWebAgent> | undefined;
	const load = () => runner ??= Promise.all([import("./web-tools.js"), import("./daily-log.js")])
		.then(([{ runWebAgent, sweepStaleWebAgents }, { createDailyLogger }]) => {
			sweepStaleWebAgents();
			const logger = createDailyLogger({ dir: logsDir() });
			return (options: WebRunOptions) => runWebAgent({ ...options, log: opts.log ?? logger.log.bind(logger) });
		})
		.catch((error) => {
			runner = undefined;
			throw error;
		});

	const search = {
		...agy_web_search,
		async execute(_toolCallId, params, signal) {
			const query = typeof params.query === "string" ? params.query.trim() : "";
			if (query === "") return toolError("query must be a non-empty string");
			if (query.length > MAX_QUERY_CHARS) return toolError(`query exceeds ${MAX_QUERY_CHARS} characters`);
			const run = await (await load())({
				prompt: query,
				gatedTool: "search_web",
				bin: opts.bin,
				cwd: opts.cwd,
				timeoutMs: opts.timeoutMs,
				signal,
			});
			if (!run.ok) return toolError(`Web search failed: ${run.error}`);
			return toolText(run.response);
		},
	} satisfies ToolDefinition<typeof agy_web_search.parameters>;

	const read = {
		...agy_read_url,
		async execute(_toolCallId, params, signal) {
			const raw = typeof params.url === "string" ? params.url.trim() : "";
			let url: URL;
			try {
				url = new URL(raw);
			} catch {
				return toolError("url must be an absolute http(s) URL");
			}
			// Allowlist: a URL parameter is untrusted input, and schemes like
			// file: or javascript: must never reach the delegate.
			if (url.protocol !== "http:" && url.protocol !== "https:") {
				return toolError("only http and https URLs are supported");
			}
			const run = await (await load())({
				prompt: `Read the content of ${url.toString()} with read_url_content and return its main content as plain text. Keep the structure (headings, lists) but drop navigation and ads.`,
				gatedTool: "read_url_content",
				bin: opts.bin,
				cwd: opts.cwd,
				timeoutMs: opts.timeoutMs,
				signal,
			});
			if (!run.ok) return toolError(`URL read failed: ${run.error}`);
			return toolText(run.response);
		},
	} satisfies ToolDefinition<typeof agy_read_url.parameters>;
	return { agy_web_search: search, agy_read_url: read };
}
