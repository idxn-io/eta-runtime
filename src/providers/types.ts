/**
 * src/providers/types.ts
 *
 * Provider interface and all shared data types for the model routing layer.
 *
 * Design notes:
 * - LLMProvider is the single abstraction all consumers depend on — never touch SDK types directly
 * - InferenceRequest / InferenceResult use our canonical types (not provider-native types)
 * - Streaming is AsyncIterable<InferenceChunk> so consumers use `for await` idioms
 * - ToolResult lives here (alongside ToolCall from core re-export) since it is
 *   only meaningful at the provider layer and not needed in the event bus layer
 */

import type { ToolCall, ToolDefinition, ContentPart } from '../core/index.js';

// Re-export core types that providers and consumers need alongside provider types
export type { ToolCall, ToolDefinition, ContentPart };

// ─── Tool Result ──────────────────────────────────────────────────────────────

/**
 * Result of a tool execution, linked back to the originating ToolCall by ID.
 * Passed in subsequent InferenceRequests so the model can see tool outputs.
 */
export interface ToolResult {
  /** The id from the ToolCall this result answers */
  toolCallId: string;
  /** Serialized result content (JSON or plain text) */
  content: string;
  /** True when the tool execution itself failed (vs. a successful error response) */
  isError?: boolean;
}

// ─── Unified Message Format ───────────────────────────────────────────────────

/**
 * A single message in a conversation thread sent to a provider.
 *
 * Providers normalize to/from this format:
 * - Anthropic: system role → separate `system` param; tool role → user-side tool_result blocks
 * - OpenAI-compat: system role → first { role: 'system' } message; tool role → individual tool messages
 */
export interface Message {
  role: 'system' | 'user' | 'assistant' | 'tool';
  /** Text or multi-modal content. Use messageToText() from core when a string is required. */
  content: string | ContentPart[];
  /**
   * Tool calls the assistant is requesting.
   * Present on assistant messages when the model wants to invoke tools.
   */
  toolCalls?: ToolCall[];
  /**
   * Results from prior tool calls.
   * Present on 'tool' role messages, one entry per tool call result.
   */
  toolResults?: ToolResult[];
}

// ─── Inference Request / Result ───────────────────────────────────────────────

/** A single tier of the system prompt, ordered by edit frequency for cache efficiency */
export interface SystemPromptTier {
  /** Cache tier: static (rarely changes), semi-static (daily), volatile (per-turn) */
  tier: 'static' | 'semi-static' | 'volatile';
  /** The text content for this tier */
  text: string;
}

/** Effort level for adaptive thinking (Claude 4.7+) */
export type ThinkingEffort = 'low' | 'medium' | 'high' | 'xhigh' | 'max';

/** Thinking API mode — 'extended' uses budget_tokens, 'adaptive' uses effort levels */
export type ThinkingMode = 'extended' | 'adaptive';

/** Extended thinking configuration */
export interface ThinkingConfig {
  /** Whether thinking is enabled */
  enabled: boolean;
  /** Maximum thinking tokens per turn (used for 'extended' mode) */
  budgetTokens: number;
  /** Thinking API mode — defaults to 'extended' for backward compat */
  mode?: ThinkingMode;
  /** Effort level for adaptive thinking (ignored in extended mode) */
  effort?: ThinkingEffort;
}

/** Request payload sent to a provider */
export interface InferenceRequest {
  /** Full conversation history including any tool calls/results */
  messages: Message[];
  /** Tool definitions the model may call */
  tools?: ToolDefinition[];
  /** Resolved model identifier (not an alias) */
  model: string;
  maxTokens?: number;
  temperature?: number;
  /** System-level prompt — providers normalize placement (separate param vs. first message) */
  systemPrompt?: string;
  /**
   * Tiered system prompt blocks for providers that support prompt caching.
   * Ordered by edit frequency: static first (cached aggressively), volatile last.
   * When present, providers should prefer this over systemPrompt.
   * Providers that don't support caching fall back to systemPrompt.
   */
  systemPromptTiers?: SystemPromptTier[];
  /**
   * AbortSignal for cancelling in-flight inference requests.
   * Used by group chat restart logic — when a new message arrives during
   * active inference, the controller aborts the stream so the loop can
   * restart with updated context.
   */
  signal?: AbortSignal;
  /**
   * Extended thinking configuration.
   * When enabled, the model uses internal chain-of-thought reasoning
   * before producing the final response. Thinking is hidden from users
   * but logged for audit/review.
   */
  thinking?: ThinkingConfig;
}

/** Complete response from a provider after a full (non-streaming) inference call */
export interface InferenceResult {
  /** Text content of the assistant response */
  content: string;
  /** Tool calls the model is requesting, if any */
  toolCalls?: ToolCall[];
  /** Token usage for cost tracking */
  usage: {
    inputTokens: number;
    outputTokens: number;
    /** Anthropic: tokens read from cache (90% cheaper) */
    cacheReadTokens?: number;
    /** Anthropic: tokens written to cache (25% more expensive, amortized over hits) */
    cacheCreationTokens?: number;
    /** Tokens used for thinking (hidden from user, logged for audit) */
    thinkingTokens?: number;
  };
  /** The actual model identifier used (may differ from requested if aliased) */
  model: string;
  /** Why the model stopped generating */
  stopReason: StopReason;
  /** Provider's raw stop reason string (e.g. 'end_turn', 'refusal'), for diagnostics */
  rawStopReason?: string;
  /** Diagnostics: provider message/request ids + content block types returned */
  diag?: ResponseDiag;
  /**
   * Extended thinking content (hidden from user, logged for audit).
   * Only present when thinking was enabled in the request.
   */
  thinking?: string;
}

/**
 * Canonical stop reasons. 'refusal' = provider safety classifier stopped the
 * response (Anthropic stop_reason=refusal). 'other' = anything unrecognised;
 * never silently fold unknown reasons into 'end'.
 */
export type StopReason = 'end' | 'tool_use' | 'max_tokens' | 'refusal' | 'pause_turn' | 'other';

/** Per-response diagnostics for request logging */
export interface ResponseDiag {
  messageId?: string;
  requestId?: string;
  /** Content block types in order, e.g. ['thinking','text'] */
  blockTypes?: string[];
  thinkingChars?: number;
  latencyMs?: number;
}

/** Single streaming chunk emitted from a provider during streaming inference */
export interface InferenceChunk {
  /** Incremental text delta for this chunk (empty string on done=true) */
  delta: string;
  /** Partial tool call data accumulated during streaming */
  toolCall?: Partial<ToolCall>;
  /** True on the final chunk — consumers should stop iterating after this */
  done: boolean;
  /** Extended thinking content — only present on final chunk if thinking was enabled */
  thinking?: string;
  /** Why the model stopped — only present on the final chunk (done=true) for providers that report it */
  stopReason?: StopReason;
  /** Provider's raw stop reason (final chunk only) */
  rawStopReason?: string;
  /** Diagnostics (final chunk only) */
  diag?: ResponseDiag;
  /** Token usage — only present on the final chunk (done=true) for providers that report it */
  usage?: {
    inputTokens: number;
    outputTokens: number;
    cacheReadTokens?: number;
    cacheCreationTokens?: number;
  };
}

// ─── Provider Interface ───────────────────────────────────────────────────────

/**
 * The unified LLM provider interface. All provider adapters implement this.
 *
 * Consumers never import from provider SDKs — they call LLMProvider methods only.
 * This makes provider swapping, mocking, and multi-provider routing transparent.
 */
export interface LLMProvider {
  /** Stable identifier for this provider, e.g. "anthropic", "openai-compat", "local" */
  readonly id: string;

  /**
   * Send a message and await the full response.
   * Throws on auth errors. Retries on rate limits (with backoff) and transient errors.
   */
  sendMessage(request: InferenceRequest): Promise<InferenceResult>;

  /**
   * Stream a message response. Yields InferenceChunk items incrementally.
   * The final chunk always has done=true.
   *
   * Usage:
   *   for await (const chunk of provider.streamMessage(request)) {
   *     if (chunk.done) break;
   *     process.stdout.write(chunk.delta);
   *   }
   */
  streamMessage(request: InferenceRequest): AsyncIterable<InferenceChunk>;

  /** Health check — returns false if the provider is unreachable or misconfigured */
  isAvailable(): Promise<boolean>;
}

// ─── Cost Tracking ────────────────────────────────────────────────────────────

/** A single recorded inference usage entry for cost/audit tracking */
export interface UsageEntry {
  timestamp: number;
  model: string;
  provider: string;
  inputTokens: number;
  outputTokens: number;
  /** Anthropic: tokens served from cache */
  cacheReadTokens?: number;
  /** Anthropic: tokens written to cache */
  cacheCreationTokens?: number;
}
