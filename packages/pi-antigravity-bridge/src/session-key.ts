import type { SimpleStreamOptions } from "@earendil-works/pi-ai";

/** Session key: prefer pi's sessionId (stable per conversation), fall back to
 *  cwd so a single pi process still resumes correctly when sessionId is absent. */
export function sessionKey(
	options: SimpleStreamOptions | undefined,
	cwd: string,
	engine: "stream-json" | "acp",
	lean = false,
): string {
	const sid = (options as { sessionId?: string } | undefined)?.sessionId;
	const base = sid && sid.length > 0 ? `sid:${sid}` : `cwd:${cwd}`;
	// Engine-scoped keys (plan 9.4): one ACP turn must never touch the stream
	// binding and vice versa. Un-suffixed keys = stream-json, byte-compatible with
	// every store that predates the ACP engine. The lean marker scopes agent
	// modes apart the same way: a lean flip restarts into a fresh conversation
	// instead of resuming history recorded under the other agent file.
	return base + (engine === "acp" ? "@acp" : "") + (lean ? "@lean" : "");
}
