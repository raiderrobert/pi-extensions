import type { ThinkingLevel } from "@earendil-works/pi-ai";
import type { AskCallRenderer } from "./ask-shell.js";
import { renderText } from "./lazy-text.js";
import { CONV_ID_RE, filterHiddenModels, mergeCatalog, parseModelLine, resolveAgyModel, type ModelEntry } from "@estebanforge/pi-ask-shared";
import { loadConfig, type AgyMode, type ThinkingTier } from "./config.js";
import { AGY_EFFORT_ORDER, toAgyEffort } from "./model-catalog.js";

const PREVIEW_MAX_CHARS = 1000;
const PREVIEW_MAX_LINES = 6;

/** Parse raw `agy models` text into tool-catalog entries: the shared line
 *  grammar + hidden-family filter + static sonnet/opus overlay. Pure: no
 *  spawn. */
export function toolModelsFromRaw(raw: string): ModelEntry[] {
	return mergeCatalog(
		filterHiddenModels(
			raw
				.split("\n")
				.map(parseModelLine)
				.filter((e): e is ModelEntry => e !== null),
		),
	);
}

export function createPresentation(catalog: ModelEntry[] | string) {
	const entries = typeof catalog === "string" ? toolModelsFromRaw(catalog) : catalog;
	const renderCall: AskCallRenderer = (args, theme, context) => {
		// Show RESOLVED model/thinking/mode (config defaults applied) so the
		// row identifies what will actually run, not just explicit args.
		const cfg = loadConfig();
		const requestedModel = (args.model as string | undefined)?.trim() || cfg.defaultModel;
		const thinkingArg = (args.thinking as string | undefined) ?? (args.effort as string | undefined);
		const resolved =
			resolveAgyModel(
				requestedModel,
				entries,
				cfg.defaultThinking,
				thinkingArg ? toAgyEffort(thinkingArg as ThinkingLevel, AGY_EFFORT_ORDER) : undefined,
			) ?? { model: requestedModel };
		const thinking: ThinkingTier = resolved.effort ?? cfg.defaultThinking;
		// Same default rule as execute: plan when the configured mode is
		// plan, so the row always names what will actually run.
		const mode: AgyMode =
			(args.mode as AgyMode | undefined) ?? (cfg.mode === "plan" ? "plan" : "accept-edits");
		const useDigest = typeof args.digest === "boolean" ? args.digest : mode === "plan";
		const isContinue =
			typeof args.conversationId === "string" && CONV_ID_RE.test(args.conversationId);

		const tags: string[] = [`model=${resolved.model}`, `thinking=${thinking}`];
		if (mode !== "accept-edits") tags.push(`mode=${mode}`);
		if (useDigest) tags.push("digest");
		if (isContinue) tags.push("continue");
		if (args.includeContext) tags.push("context=full");
		if (args.background) tags.push("bg");

		let text = theme.fg("success", theme.bold("AskAntigravity "));
		text += `${theme.fg("accent", `[${tags.join(", ")}]`)} `;

		const prompt = String(args.prompt ?? "");
		const truncated = prompt.length > PREVIEW_MAX_CHARS ? prompt.slice(0, PREVIEW_MAX_CHARS) : prompt;
		const lines = truncated.split("\n").slice(0, PREVIEW_MAX_LINES);
		text += theme.fg("muted", `"${lines.join("\n")}"`);
		if (prompt.length > PREVIEW_MAX_CHARS || prompt.split("\n").length > PREVIEW_MAX_LINES) {
			text += theme.fg("dim", " …");
		}
		return renderText(text, context?.invalidate);
	};
	return { entries, renderCall };
}
