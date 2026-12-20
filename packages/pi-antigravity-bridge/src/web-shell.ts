import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { WebRunOptions } from "./web-tools.js";
import { logsDir } from "./config.js";

const MAX_QUERY_CHARS = 2000;

const QUOTA_NOTE =
	"Each call spawns a one-shot Antigravity CLI process and consumes your Antigravity quota.";

const toolText = (text: string) => ({ content: [{ type: "text" as const, text }], details: {} });
const toolError = (text: string) => ({ content: [{ type: "text" as const, text }], isError: true as const, details: {} });

/** Register agy_web_search + agy_read_url. Call only when config.webTools is
 *  on - registration is the opt-in. */
export function registerWebTools(
	pi: ExtensionAPI,
	opts: { bin?: string; cwd?: string; timeoutMs?: number; log?: WebRunOptions["log"] } = {},
): void {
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

	pi.registerTool({
		name: "agy_web_search",
		label: "Antigravity Web Search",
		description: `Search the live web via Google Antigravity. Returns a short cited answer, not raw results. Use when the question needs current information. ${QUOTA_NOTE}`,
		parameters: {
			type: "object",
			required: ["query"],
			properties: {
				query: {
					type: "string",
					description: `What to search for. Max ${MAX_QUERY_CHARS} characters.`,
				},
			},
		} as const,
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
	});

	pi.registerTool({
		name: "agy_read_url",
		label: "Antigravity Read URL",
		description: `Fetch the content of a public http(s) URL via Google Antigravity and get its main content back as text. Use for pages you need to read. ${QUOTA_NOTE}`,
		parameters: {
			type: "object",
			required: ["url"],
			properties: {
				url: {
					type: "string",
					description: "Absolute http(s) URL to read.",
				},
			},
		} as const,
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
	});
}
