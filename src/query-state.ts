// All per-query and per-turn mutable state lives here. Each started provider
// query owns a fresh context; a tool-result callback uses the same context.
//
// Extracted from index.ts so tests can import without activating the extension.

import type { AssistantMessage, AssistantMessageEventStream, Context, Model, SimpleStreamOptions } from "@oh-my-pi/pi-coding-agent/extensibility/legacy-pi-ai-shim";
import type { McpResult } from "./extract-tool-results.js";
import type { PromptStream } from "./prompt-stream.js";
import type { Query, SDKMessage, SDKRateLimitInfo } from "@anthropic-ai/claude-agent-sdk";
import type { ContentBlockParam } from "@anthropic-ai/sdk/resources";
import type { Fingerprint } from "./usage-ledger.js";
import type { ThinkingPlan } from "./effort.js";
import { emptyUsage, ReplyUsage } from "./usage.js";

export interface PendingToolCall {
	toolName: string;
	resolve: (result: McpResult) => void;
}

// OMP 19.3 has the frame observer but not the provider retry observer.
interface RequestObservers {
	onSseEvent?: SimpleStreamOptions["onSseEvent"];
	onProviderRetry?: (retry: {
		at: number; attempt: number; maxAttempts: number; delayMs: number; status?: number; reason: string;
	}, model: Model) => void;
}

export class QueryContext {
	// Query-scoped (fully isolated per query)
	activeQuery: Query | null = null;
	fingerprint?: Fingerprint;
	sessionKey?: string;
	modelPlan?: { cliModel: string; thinking: ThinkingPlan; maxTokens?: number; cwd?: string; systemKey?: string; toolsKey?: string };
	/** Rebind the active AbortSignal for the current turn of this query (persistent or in-memory). */
	setSignal?: (signal: AbortSignal | undefined) => void;
	/** A session-owned SDK query that keeps its history only in memory. */
	memory?: {
		requestKey: string;
		finalAssistant?: string;
		idle: boolean;
	};
	/** Newest OMP history rewrite represented in this SDK query. */
	historyRewriteAt = 0;
	/** Stop this SDK query without ending OMP's turn, before replacing its history. */
	retire: (() => void) | undefined;
	/** The session file this query resumed, whose tool rounds a rollback can keep. */
	mirrorSessionId: string | undefined;
	/** Only visible assistant records survive as fork targets when Claude Code loads the mirror. */
	lastAssistantUuid?: string;
	currentPiStream: AssistantMessageEventStream | null = null;
	private onFrame?: RequestObservers["onSseEvent"];
	private onRetry?: RequestObservers["onProviderRetry"];
	history: readonly string[] = [];
	toolAssistant?: string;
	lastRequestMessage?: Context["messages"][number];
	pendingToolCalls = new Map<string, PendingToolCall>();
	pendingResults = new Map<string, McpResult>();
	turnToolCallIds: string[] = [];
	/** The tool round feeding this OMP stream, kept even after message_start. */
	deliveredToolIds?: readonly string[];
	rateLimitStop?: SDKRateLimitInfo;
	autoLearnCapture = false;
	toolsDisabled = false;
	/** The SDK child must close without waiting for tool results or another prompt. */
	terminalTurn = false;
	nextHandlerIdx = 0;
	deferredUserMessages: ContentBlockParam[][] = [];
	/** Error text from a failed Claude Code result (is_error / non-success subtype). */
	resultError: string | undefined = undefined;
	/** Set when a request was billed to Extra Usage and the bridge stopped the query. */
	extraUsageBlocked = false;
	/** Claude Code's open input for this query; steers are written into it mid-turn. */
	promptStream: PromptStream | null = null;
	/** Steers written to Claude Code but not yet echoed back as consumed. */
	pendingSteerUuids = new Set<string>();
	/** Set by the abort handler; a tool-result hold that wakes after it delivers nothing. */
	aborted = false;
	/** When this query's latest large cache write is readable (cache-settle.ts); 0 for none. */
	cacheReadableAt = 0;
	/** Hold on the tool results that trigger the next request, for its ledger entry. */
	heldMs = 0;

	// Per-turn (reset together)
	turnOutput: AssistantMessage | null = null;
	replyUsage!: ReplyUsage;
	discardResponse = false;
	turnStarted = false;
	responseStart = 0;
	streamResponseId?: string;
	streamedResponse = false;
	streamedStop = false;
	replacementPrefix?: string;
	turnSawToolCall = false;

	// Each tool result starts a new OMP request inside the same SDK query.
	bindObservers({ onSseEvent, onProviderRetry }: RequestObservers = {}): void {
		this.onFrame = onSseEvent;
		this.onRetry = onProviderRetry;
	}

	reportProgress(message: SDKMessage, model: Model): void {
		if (!this.currentPiStream) return;
		try {
			if (message.type === "stream_event") {
				this.onFrame?.({ event: message.event.type, data: JSON.stringify(message.event), raw: [] }, model);
			} else if (message.type === "system" && message.subtype === "thinking_tokens") {
				// Hidden thinking estimates are progress, not output or billable usage.
				this.onFrame?.({ event: message.subtype, data: JSON.stringify({
					estimated_tokens: message.estimated_tokens, estimated_tokens_delta: message.estimated_tokens_delta,
				}), raw: [] }, model);
			} else if (message.type === "system" && message.subtype === "api_retry") {
				this.onRetry?.({
					at: Date.now(), attempt: message.attempt, maxAttempts: message.max_retries + 1,
					delayMs: message.retry_delay_ms, status: message.error_status ?? undefined, reason: message.error,
				}, model);
			}
		} catch { /* Diagnostic observers cannot interrupt a reply. */ }
	}

	get turnBlocks(): Array<any> {
		if (!this.turnOutput) throw new Error("turnBlocks accessed before resetTurnState");
		return this.turnOutput.content;
	}

	resetTurnState(model: Model<any>): void {
		this.turnOutput = {
			role: "assistant", content: [],
			api: model.api, provider: model.provider, model: model.id,
			usage: emptyUsage(),
			stopReason: "stop", timestamp: Date.now(),
		};
		this.replyUsage = new ReplyUsage();
		this.discardResponse = false;
		this.turnStarted = false;
		this.lastAssistantUuid = undefined;
		this.responseStart = 0;
		this.streamResponseId = undefined;
		this.streamedResponse = false;
		this.streamedStop = false;
		this.replacementPrefix = undefined;
		this.turnSawToolCall = false;
		// turnToolCallIds and nextHandlerIdx are NOT reset — they persist across
		// tool-result delivery callbacks within the same assistant message.
	}
}
