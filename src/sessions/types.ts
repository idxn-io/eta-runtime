/**
 * src/sessions/types.ts
 *
 * Core data types for the session management layer.
 *
 * Sessions are the isolated container for a conversation — they hold message
 * history, track token usage, and carry enough metadata to drive compaction
 * decisions. No session state leaks to another.
 *
 * Design notes:
 * - SessionMessage mirrors the provider's Message type but adds session-layer
 *   concerns (tokenEstimate, significance, id, timestamp).
 * - ToolCall / ToolResult live here as session-scoped copies; they're derived
 *   from inference events, not the provider SDK types directly.
 * - significance is reserved for M12 — stored as undefined until then.
 */

import type { ContentPart } from '../core/event-types.js';
export type { ContentPart };

// ─── Tool Shapes (session-scoped) ─────────────────────────────────────────────

/** A tool call recorded in session history */
export interface SessionToolCall {
  /** Tool call ID from the model */
  id: string;
  /** Name of the tool invoked */
  name: string;
  /** Parsed arguments */
  arguments: Record<string, unknown>;
}

/** A tool result recorded alongside the tool call it answers */
export interface SessionToolResult {
  /** Matches the SessionToolCall.id this answers */
  toolCallId: string;
  /** Serialized result content */
  content: string;
  /** True if the tool execution itself failed */
  isError?: boolean;
}

// ─── Session Message ──────────────────────────────────────────────────────────

/**
 * A single message in a session's conversation history.
 *
 * tokenEstimate is calculated at insertion time using TokenEstimator.estimate().
 * It is a heuristic (chars/4) until tiktoken integration is added in a future milestone.
 */
export interface SessionMessage {
  /** UUID assigned at insertion time */
  id: string;
  role: 'system' | 'user' | 'assistant' | 'tool';
  /** Text or multi-modal content. Use messageToText() from core when a string is required. */
  content: string | ContentPart[];
  /** Present on assistant messages when the model requested tool invocations */
  toolCalls?: SessionToolCall[];
  /** Present on tool messages returning results to the model */
  toolResults?: SessionToolResult[];
  /** Unix ms timestamp of insertion */
  timestamp: number;
  /** Heuristic token estimate for this message (Math.ceil(content.length / 4)) */
  tokenEstimate: number;
  /**
   * Relevance score 0–1 for compaction prioritisation.
   * Undefined until M12 significance scoring is implemented.
   */
  significance?: number;
}

// ─── Session Metadata ─────────────────────────────────────────────────────────

/**
 * Running aggregate statistics for a session.
 * Kept in sync by SessionManager on every addMessage call.
 */
export interface SessionMetadata {
  /** Running sum of all message tokenEstimates in the current history */
  totalTokens: number;
  /** Current message count (after any compaction) */
  messageCount: number;
  /** Active model identifier for this session */
  model: string;
  /** How many times this session has been compacted */
  compactionCount: number;
  /** Timestamp of the last compaction, undefined if never compacted */
  lastCompactedAt?: number;
  /**
   * Last known actual input token count from provider response.
   * This is the REAL token count reported by the model (e.g. Anthropic usage.input_tokens),
   * which includes system prompt tiers + tool schemas + all messages.
   * Used by shouldCompact() for accurate compaction decisions.
   * Undefined until the first inference response is received.
   */
  lastKnownInputTokens?: number;
  /**
   * Estimated non-message token overhead (system prompt + tool schemas).
   * Computed as lastKnownInputTokens - totalTokens (heuristic message estimate).
   * Used to avoid compaction loops: shouldCompact subtracts this from the
   * real token count so it only evaluates message growth, not fixed overhead.
   * Undefined until first inference after compaction.
   */
  systemPromptOverhead?: number;
}

// ─── Session ──────────────────────────────────────────────────────────────────

/**
 * A fully-hydrated session record.
 *
 * Keys follow the pattern "domain:sub:id" (e.g. "main:telegram:123456789",
 * "subagent:uuid", "cron:jobId:runId"). Colons are replaced with underscores
 * for filesystem filenames — see SessionStore for the mapping.
 */
export interface Session {
  /** Canonical session identifier, e.g. "main:telegram:123456789" */
  key: string;
  /** Which agent this session belongs to */
  agentId: string;
  /** Unix ms timestamp when the session was created */
  createdAt: number;
  /** Unix ms timestamp of the last addMessage call */
  lastActiveAt: number;
  /** Full message history (possibly compacted) */
  messages: SessionMessage[];
  metadata: SessionMetadata;
}

// ─── Session Summary ──────────────────────────────────────────────────────────

/**
 * Lightweight summary returned by SessionStore.list().
 * Avoids loading full message history for listing/filtering.
 */
export interface SessionSummary {
  key: string;
  agentId: string;
  createdAt: number;
  lastActiveAt: number;
  metadata: SessionMetadata;
}

// ─── Session Config ───────────────────────────────────────────────────────────

/**
 * Configuration for the SessionManager's compaction triggers.
 *
 * softThreshold: fraction of contextWindow at which shouldCompact() → true
 * hardThreshold: fraction at which compaction is considered urgent
 *   (reserved for M12 / hard-eviction path; not enforced yet)
 */
export interface SessionConfig {
  /** Total context window size in tokens for the default model */
  contextWindow: number;
  /**
   * Fraction (0–1) of contextWindow at which compaction should be triggered.
   * e.g. 0.8 means compact when totalTokens > contextWindow * 0.8
   */
  softThreshold: number;
  /**
   * Fraction (0–1) at which compaction is urgent.
   * Stored for M12 — not enforced in v1.
   */
  hardThreshold: number;
}

// ─── Compaction Result ────────────────────────────────────────────────────────

/** Result returned by Compactor.compact() */
export interface CompactionResult {
  /** The generated summary text inserted as a system-role summary message */
  summary: string;
  /** Number of messages that were replaced by the summary */
  removedCount: number;
  /** Number of recent messages preserved verbatim after the summary */
  preservedCount: number;
}
