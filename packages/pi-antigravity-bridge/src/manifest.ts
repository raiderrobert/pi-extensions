const text = (description: string) => ({ type: "string", description } as const);
const quota = "Each call spawns a one-shot Antigravity CLI process and consumes your Antigravity quota.";

export const commands = {
	"agy": "Antigravity provider: doctor (health + settings), settings picker, clear sessions. Usage: /agy [doctor|auth|auth-manual|engine stream-json|acp|mode plan|accept-edits|readonly on|off|permissions on|off|ask on|off|model <alias>|thinking low|medium|high|xhigh|agent <name|off>|subagents|quota|artifacts [open <n|name>]|tasks [tail <id>]|bridge all|mcp|codemode|none|tools [hide|show <name>|reset]|web on|off|digest on|off|system-prompt on|off|timeout <1-1440|off>|patch-cleanup|clear]",
	"google-account": "Show the Google account and subscription used by Antigravity.",
	"agy-stop": "Stop a background AskAntigravity run (id prefix, or the only running one). Usage: /agy-stop [runId]",
};

export const AskAntigravity = {
	name: "AskAntigravity", label: "Ask Antigravity",
	description: `Delegate a self-contained sub-task to Google Antigravity. agy is the CLI for Gemini, so this tool is reached under three equivalent names the user may use interchangeably: **gemini**, **antigravity**, and **agy**. When the user says "ask gemini", "ask antigravity", "ask agy", or otherwise refers to any of these, call THIS tool. agy runs its OWN tool loop: it can read, write, edit, and execute inside the workspace, then returns its final answer. Use for a second opinion from a different model family, Gemini-specific reasoning, or isolated sub-tasks you do not need to drive step-by-step. Provide a complete, self-contained task description; agy will not see this conversation.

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
- An explicit level beats a tier embedded in model ("gemini-4-carbon-high") and the configured default. Omit both for the configured default.`,
	parameters: {
		type: "object", required: ["prompt"],
		properties: {
			prompt: text("Self-contained task for agy. Include all context agy needs; it cannot see this conversation."),
			cwd: text("Absolute workspace path agy runs in. Defaults to the current project root."),
			model: text("Model alias or exact id. Omit for the configured default (gemini-helium, fast all-rounder). Gemini lines: 'gemini-helium' (default), 'gemini-4-hydrogen' (previous line), 'gemini-4-neon' (more capable), 'gemini-4-carbon' (most capable). Tier via suffix: 'gemini-helium-xhigh'. Legacy 'flash'/'pro' resolve to the deprecated 3.x era."),
			thinking: text("Thinking level (= agy effort tier). pi vocabulary: minimal|low|medium|high|xhigh|max; passes through when the target model lists the tier (the Gemini 4 line ships xhigh) and clamps to the nearest tier below otherwise. Overrides a tier embedded in `model`. Omit for the configured default."),
			effort: text("Alias for `thinking` (agy's own name for the same knob). Pass ONE of the two; different values on both is an error."),
			mode: {anyOf: [{type: "string",const: "plan"},{type: "string",const: "accept-edits"}],description: "agy execution mode. 'plan' = plan-shaped run: the CLI does not enforce review-only (see the tool description); the staged reviewer agent's toolset omits file-editing tools as a damper. 'accept-edits' = agy applies edits. Omit to follow the configured default (plan when config mode is plan, else accept-edits)."},
			digest: {type: "boolean",description: "Request compact digests instead of full file contents. Defaults on for plan, off for accept-edits."},
			conversationId: text("Omit for a one-shot. To CONTINUE a previous agy conversation, pass the conversationId returned in that call's details."),
			timeoutMinutes: {type: "number",description: "Hard cap on the agy run in minutes. Default 30. Fractional minutes allowed; must be above 0 and at most 35791. The prompt carries a matching [TIME BUDGET] notice."},
			includeContext: {type: "boolean",description: "When true, export the current pi conversation (resolved, as markdown) to a temp file inside the workspace and tell agy to read it first. Default false (isolated one-shot). Opt in only when the user explicitly wants agy to see the full conversation; it costs agy tokens to read."},
			background: {type: "boolean",description: "background (optional, default false). Default is blocking: you wait and get the answer in this call. If true: the run starts now, the call returns a runId at once, no answer yet. When the run ends, a message arrives with the full answer and the resume handle (conversationId). Do not poll. Do not wait. Use background only if ALL are true: 1. You have real independent work to do now. 2. A late answer is acceptable. 3. You need no follow-up before the message arrives. No other work? Blocking is strictly better: no extra turn. A fresh run has no resume handle until the message arrives. Never use background with write access to files you are editing.",default: false},
		},
	},
} as const;

export const agy_web_search = {
	name: "agy_web_search", label: "Antigravity Web Search",
	description: `Search the live web via Google Antigravity. Returns a short cited answer, not raw results. Use when the question needs current information. ${quota}`,
	parameters: {
		type: "object", required: ["query"],
		properties: {
			query: text("What to search for. Max 2000 characters."),
		},
	},
} as const;

export const agy_read_url = {
	name: "agy_read_url", label: "Antigravity Read URL",
	description: `Fetch the content of a public http(s) URL via Google Antigravity and get its main content back as text. Use for pages you need to read. ${quota}`,
	parameters: {
		type: "object", required: ["url"],
		properties: {
			url: text("Absolute http(s) URL to read."),
		},
	},
} as const;

export const antigravity = {
	name: "antigravity", label: "Antigravity",
	description: ``,
	parameters: {
		type: "object", required: ["tool","key"],
		properties: {
			tool: text("agy tool name that produced this step."),
			key: text("Internal replay key. Do not fabricate."),
		},
	},
} as const;
