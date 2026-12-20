import type { ExtensionAPI, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { loadText, renderText } from "./lazy-text.js";
import type { ModelEntry } from "@estebanforge/pi-ask-shared";
import type { AgyDetails, createAskRuntime } from "./ask-tool.js";

import { AskAntigravity, commands } from "./manifest.js";

export const DEFAULT_TIMEOUT_MIN = 30;
const PREVIEW_MAX_CHARS = 1000;
const PREVIEW_MAX_LINES = 6;
const parameters = AskAntigravity.parameters;

export type AskExecute = ToolDefinition<typeof parameters, AgyDetails>["execute"];
type AskRuntime = ReturnType<typeof createAskRuntime>;
export type AskCallRenderer = NonNullable<ToolDefinition<typeof parameters, AgyDetails>["renderCall"]>;

export async function registerAskAntigravityTool(...args: Parameters<typeof createAskHandlers>): Promise<void> {
	const { tool, stop, shutdown } = createAskHandlers(...args);
	const [pi] = args;
	pi.on("session_shutdown", shutdown);
	pi.registerCommand("agy-stop", stop);
	pi.registerTool(tool);
}

export function createAskHandlers(
	pi: ExtensionAPI,
	catalog: ModelEntry[] | string,
	/** Daily file log sink (src/daily-log.ts). Records lifecycle, never
	 *  prompt text. Level matches DailyLogger: debug is the AGY_DEBUG-only
	 *  verbose tier; info/warn/error always land. */
	log?: (event: string, data?: unknown, level?: "debug" | "info" | "warn" | "error") => void,
	activate?: () => Promise<unknown>,
) {
	let runtime: AskRuntime | undefined;
	let pending: Promise<AskRuntime> | undefined;
	let presentation: ReturnType<typeof import("./ask-registration.js").createPresentation> | undefined;
	let preparing: Promise<NonNullable<typeof presentation>> | undefined;
	const prepare = () => preparing ??= import("./ask-registration.js")
		.then(({ createPresentation }) => presentation = createPresentation(catalog))
		.catch((error) => {
			preparing = undefined;
			throw error;
		});
	const load = () => pending ??= Promise.all([import("./ask-tool.js"), prepare(), loadText(), activate?.()])
		.then(([{ createAskRuntime }, { entries }]) => runtime = createAskRuntime(pi, entries, log))
		.catch((error) => {
			pending = undefined;
			throw error;
		});
	const shutdown = () => {
		const active = runtime;
		const starting = pending;
		runtime = undefined;
		pending = undefined;
		if (active) active.shutdown();
		else if (starting) return starting.then((instance) => instance.shutdown());
	};
	const stop: Parameters<ExtensionAPI["registerCommand"]>[1] = {
		description: commands["agy-stop"],
		handler: async (args, ctx) => {
			const message = await (await load()).stopBackground(args ?? "");
			if (ctx.hasUI) ctx.ui.notify(message, "info");
		},
	};

	const tool = {
		...AskAntigravity,
		renderCall(args, theme, context) {
			if (presentation) return presentation.renderCall(args, theme, context);
			void prepare().then(() => context?.invalidate?.(), () => {});
			return renderText("AskAntigravity", context?.invalidate);
		},
		renderResult(result, { expanded, isPartial }, theme, context) {
			const d = result.details as AgyDetails | undefined;
			if (isPartial) {
				const status = result.content[0]?.type === "text" ? result.content[0].text : "working...";
				return renderText(theme.fg("success", "◉ AskAntigravity ") + theme.fg("muted", status), context?.invalidate);
			}

			const body = result.content[0]?.type === "text" ? result.content[0].text : "";
			const errored =
			!!d?.refused || d?.exitCode !== 0 || !!d?.aborted || !!d?.timedOut || !!d?.empty;

			let text = errored
				? theme.fg("error", "✗ AskAntigravity error")
				: theme.fg("success", "✓ AskAntigravity");

			const rTags: string[] = [];
			if (d?.resolvedModel || d?.model) rTags.push(`model=${d?.resolvedModel ?? d?.model}`);
			if (d?.thinking) rTags.push(`thinking=${d.thinking}`);
			if (d?.mode && d.mode !== "accept-edits") rTags.push(`mode=${d.mode}`);
			if (d?.includeContext) rTags.push("context=full");
			if (rTags.length) text += ` ${theme.fg("accent", `[${rTags.join(", ")}]`)}`;
			if (d?.durationMs) text += ` ${theme.fg("dim", `${(d.durationMs / 1000).toFixed(1)}s`)}`;

			if (expanded) {
				if (body) text += `\n${theme.fg("toolOutput", body)}`;
			} else {
				const truncated = body.length > PREVIEW_MAX_CHARS ? body.slice(0, PREVIEW_MAX_CHARS) : body;
				const lines = truncated.split("\n").slice(0, PREVIEW_MAX_LINES);
				if (lines.length) text += `\n${theme.fg("toolOutput", lines.join("\n"))}`;
				if (body.length > PREVIEW_MAX_CHARS || body.split("\n").length > PREVIEW_MAX_LINES) {
					text += `\n${theme.fg("dim", `… (${context.keyHint("app.tools.expand", "to expand")})`)}`;
				}
			}
			return renderText(text, context?.invalidate);
		},
		async execute(...args) {
			return (await load()).execute(...args);
		},
	} satisfies ToolDefinition<typeof parameters, AgyDetails>;
	return { tool, stop, shutdown };
}
