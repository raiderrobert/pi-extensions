import type { ThinkingLevel } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { loadText, renderText } from "./lazy-text.js";
import { backgroundFlagText, CONV_ID_RE, filterHiddenModels, MAX_TIMEOUT_MINUTES, mergeCatalog, parseModelLine, resolveAgyModel, type ModelEntry } from "@estebanforge/pi-ask-shared";
import type { AgyDetails, createAskRuntime } from "./ask-tool.js";
import { loadConfig, type AgyMode, type ThinkingTier } from "./config.js";
import { AGY_EFFORT_ORDER, toAgyEffort } from "./models.js";

const AGY_DESCRIPTION = `Delegate a self-contained sub-task to Google Antigravity. agy is the CLI for Gemini, so this tool is reached under three equivalent names the user may use interchangeably: **gemini**, **antigravity**, and **agy**. When the user says "ask gemini", "ask antigravity", "ask agy", or otherwise refers to any of these, call THIS tool. agy runs its OWN tool loop: it can read, write, edit, and execute inside the workspace, then returns its final answer. Use for a second opinion from a different model family, Gemini-specific reasoning, or isolated sub-tasks you do not need to drive step-by-step. Provide a complete, self-contained task description; agy will not see this conversation.

TWO MODES (you choose):
- **One-shot (isolated)**: omit conversationId. agy starts fresh with no memory of prior calls. Use for independent questions.
- **Continued conversation**: pass the conversationId returned in the PREVIOUS call's details (details.conversationId). agy resumes that conversation with full context intact.

EXECUTION MODES (param: mode):
- **plan**: agy proposes a plan for review-shaped tasks. NOT a security boundary: the CLI does not gate writes under plan mode (upstream google-antigravity/antigravity-cli#1181, probed 2026-10-07: the write can execute in the same turn). The run additionally stages a temporary restricted agent whose toolset has no file-editing tools, as a damper, and the skip-permissions flag is never passed. Inline the material to review - a plan run cannot fetch it.
- **accept-edits**: agy applies edits directly inside the workspace. Default unless the configured mode is plan.

COMPACT OUTPUT (param: digest): when true, the prompt is prefixed to request compact digests instead of full file contents. Defaults on for plan, off for accept-edits.

THINKING LEVEL (params: thinking, effort - SYNONYMS for one knob):
- pi calls it thinking, agy calls it effort. Same thing. Pass ONE of the two.
- Values (pi vocabulary): minimal|low|medium|high|xhigh|max. Clamped to agy's low|medium|high; unknown values fall back to low. "peer review on high thinking" -> thinking: "high".
- An explicit level beats a tier embedded in model ("gemini-4-carbon-high") and the configured default. Omit both for the configured default.`;

// Delegations legitimately run long (research, review, analysis); a short
// default kills the run mid-task and the caller re-pays the whole prompt.
export const DEFAULT_TIMEOUT_MIN = 30;
// renderCall / renderResult preview limits (match pi-claude-bridge).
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

const parameters = {
	type: "object",
	required: ["prompt"],
	properties: {
		prompt: {
			type: "string",
			description: "Self-contained task for agy. Include all context agy needs; it cannot see this conversation.",
		},
		cwd: {
			type: "string",
			description: "Absolute workspace path agy runs in. Defaults to the current project root.",
		},
		model: {
			type: "string",
			description: "Model alias or exact id. Omit for the configured default (gemini-helium, fast all-rounder). Gemini lines: 'gemini-helium' (default), 'gemini-4-hydrogen' (previous line), 'gemini-4-neon' (more capable), 'gemini-4-carbon' (most capable). Tier via suffix: 'gemini-helium-xhigh'. Legacy 'flash'/'pro' resolve to the deprecated 3.x era.",
		},
		thinking: {
			type: "string",
			description: "Thinking level (= agy effort tier). pi vocabulary: minimal|low|medium|high|xhigh|max; passes through when the target model lists the tier (the Gemini 4 line ships xhigh) and clamps to the nearest tier below otherwise. Overrides a tier embedded in `model`. Omit for the configured default.",
		},
		effort: {
			type: "string",
			description: "Alias for `thinking` (agy's own name for the same knob). Pass ONE of the two; different values on both is an error.",
		},
		mode: {
			anyOf: [{ type: "string", const: "plan" }, { type: "string", const: "accept-edits" }],
			description: "agy execution mode. 'plan' = plan-shaped run: the CLI does not enforce review-only (see the tool description); the staged reviewer agent's toolset omits file-editing tools as a damper. 'accept-edits' = agy applies edits. Omit to follow the configured default (plan when config mode is plan, else accept-edits).",
		},
		digest: {
			type: "boolean",
			description: "Request compact digests instead of full file contents. Defaults on for plan, off for accept-edits.",
		},
		conversationId: {
			type: "string",
			description: "Omit for a one-shot. To CONTINUE a previous agy conversation, pass the conversationId returned in that call's details.",
		},
		timeoutMinutes: {
			type: "number",
			description: `Hard cap on the agy run in minutes. Default ${DEFAULT_TIMEOUT_MIN}. Fractional minutes allowed; must be above 0 and at most ${MAX_TIMEOUT_MINUTES}. The prompt carries a matching [TIME BUDGET] notice.`,
		},
		includeContext: {
			type: "boolean",
			description: "When true, export the current pi conversation (resolved, as markdown) to a temp file inside the workspace and tell agy to read it first. Default false (isolated one-shot). Opt in only when the user explicitly wants agy to see the full conversation; it costs agy tokens to read.",
		},
		background: {
			type: "boolean",
			description: backgroundFlagText("conversationId"),
			default: false,
		},
	},
} as const;

export type AskExecute = ToolDefinition<typeof parameters, AgyDetails>["execute"];
type AskRuntime = ReturnType<typeof createAskRuntime>;

/** Register the AskAntigravity tool. Call once from the extension entry.
 *  `entries` is the merged live+overlay catalog discovered at load. */
export async function registerAskAntigravityTool(
	pi: ExtensionAPI,
	entries: ModelEntry[],
	/** Daily file log sink (src/daily-log.ts). Records lifecycle, never
	 *  prompt text. Level matches DailyLogger: debug is the AGY_DEBUG-only
	 *  verbose tier; info/warn/error always land. */
	log?: (event: string, data?: unknown, level?: "debug" | "info" | "warn" | "error") => void,
	ensureGate?: () => Promise<unknown>,
): Promise<void> {
	let runtime: AskRuntime | undefined;
	let pending: Promise<AskRuntime> | undefined;
	const load = () => pending ??= Promise.all([import("./ask-tool.js"), loadText()])
		.then(([{ createAskRuntime }]) => runtime = createAskRuntime(pi, entries, log, ensureGate))
		.catch((error) => {
			pending = undefined;
			throw error;
		});
	pi.on("session_shutdown", () => {
		const active = runtime;
		const starting = pending;
		runtime = undefined;
		pending = undefined;
		if (active) active.shutdown();
		else if (starting) return starting.then((instance) => instance.shutdown());
	});
	pi.registerCommand("agy-stop", {
		description: "Stop a background AskAntigravity run (id prefix, or the only running one). Usage: /agy-stop [runId]",
		handler: async (args, ctx) => {
			const message = await (await load()).stopBackground(args ?? "");
			if (ctx.hasUI) ctx.ui.notify(message, "info");
		},
	});

	pi.registerTool({
		name: "AskAntigravity",
		label: "Ask Antigravity",
		description: AGY_DESCRIPTION,
		parameters,
		renderCall(args, theme, context) {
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
	});
}
