import { createHash } from "node:crypto";
import type { Context } from "@oh-my-pi/pi-coding-agent/extensibility/legacy-pi-ai-shim";
import { PROVIDER_ID } from "./convert.js";

/** Hash outbound content and tool pairing, ignoring timestamps and accounting. */
export function messageFingerprint(message: Context["messages"][number]): string {
	const hash = createHash("sha256");
	hash.update(JSON.stringify([message.role, outboundContent(message.content)]));
	if (message.role === "toolResult") hash.update(JSON.stringify([message.toolCallId, message.isError]));
	if (message.role === "assistant" && message.content.some((block) => block.type === "thinking" && block.thinkingSignature)) {
		hash.update(String(message.provider === PROVIDER_ID || message.api === "anthropic"));
	}
	return hash.digest("base64url");
}

// OMP keeps its copy of a streamed block with the bridge's stream index, and
// records a traced tool call's intent on it afterwards. Neither field reaches
// Claude, so neither may look like a history rewrite.
function outboundContent(content: Context["messages"][number]["content"]): unknown {
	if (!Array.isArray(content)) return content;
	return content.map((block) => {
		if (!("index" in block) && !("intent" in block)) return block;
		const { index: _index, intent: _intent, ...rest } = block as typeof block & { index?: number; intent?: string };
		return rest;
	});
}

export function historyMatches(previous: readonly string[], current: readonly string[], length: number): boolean {
	if (previous.length < length || current.length < length) return false;
	for (let i = 0; i < length; i++) if (previous[i] !== current[i]) return false;
	return true;
}
