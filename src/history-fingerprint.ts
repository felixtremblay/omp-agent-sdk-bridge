import { createHash } from "node:crypto";
import type { Context } from "@oh-my-pi/pi-coding-agent/extensibility/legacy-pi-ai-shim";
import { PROVIDER_ID } from "./convert.js";

type Message = Context["messages"][number];

/** Hash outbound content and tool pairing, ignoring OMP's display metadata. */
export function messageFingerprint(message: Message): string {
	const content = outboundContent(message);
	const fields = message.role === "toolResult"
		? [message.role, content, message.toolCallId, message.isError]
		: [message.role, content];
	return createHash("sha256").update(JSON.stringify(fields, canonicalObjectKeys)).digest("base64url");
}

function outboundContent(message: Message): unknown {
	const { content } = message;
	if (!Array.isArray(content)) return content;
	const signedThinking = message.role === "assistant" &&
		(message.provider === PROVIDER_ID || message.api === "anthropic");
	const blocks = [];
	for (const block of content) {
		if (block.type === "text") {
			blocks.push([block.type, block.text]);
		} else if (block.type === "image" && message.role !== "assistant") {
			blocks.push([block.type, block.mimeType, block.data]);
		} else if (block.type === "thinking" && signedThinking && block.thinkingSignature) {
			blocks.push([block.type, block.thinking ?? "", block.thinkingSignature]);
		} else if (block.type === "toolCall") {
			blocks.push([block.type, block.id, block.name, block.arguments ?? {}]);
		}
	}
	return blocks;
}

// Tool inputs are JSON objects: key order does not change the call, but array order does.
function canonicalObjectKeys(_key: string, value: unknown): unknown {
	if (value === null || typeof value !== "object" || Array.isArray(value)) return value;
	const keys = Object.keys(value);
	if (keys.every((key, i) => i === 0 || keys[i - 1] <= key)) return value;
	const ordered: Record<string, unknown> = Object.create(null);
	for (const key of keys.sort()) ordered[key] = (value as Record<string, unknown>)[key];
	return ordered;
}

export function historyMatches(previous: readonly string[], current: readonly string[], length: number): boolean {
	if (previous.length < length || current.length < length) return false;
	for (let i = 0; i < length; i++) if (previous[i] !== current[i]) return false;
	return true;
}
