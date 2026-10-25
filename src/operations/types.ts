/**
 * src/operations/types.ts
 *
 * Operation Executor types — the unified inference management layer for Eta.
 *
 * An Operation is a typed, serializable description of work that requires
 * inference. The executor resolves all context and lifecycle concerns from
 * this descriptor: session setup, system prompt tiers, compaction, context
 * ceiling, inference loop, result routing.
 *
 * Heritage: PhoenixSector World.queueOperation() / SerializationRegistry
 */

import type { MessageContent } from '../core/event-types.js';

// ─── Source ───────────────────────────────────────────────────────────────────

/** Who created this operation */
export type OperationSource =
  | 'channel'     // Inbound message from Telegram/Browser/IRC/etc.
  | 'scheduler'   // Cron job or heartbeat
  | 'subagent'    // Sub-agent spawn or send
  | 'mesh-task'   // Cross-runtime task from a mesh peer
  | 'module';     // Module-initiated inference

// ─── Session Strategy ─────────────────────────────────────────────────────────

/**
 * How to set up the session for this operation.
 *
 * - existing: Inject into a live session. Errors if it doesn't exist.
 * - isolated: Create a fresh session with its own system prompt.
 * - seeded:   Create a fresh session, seeded with messages from a source
 *             session starting from anchorMessageId forward.
 */
export type SessionStrategy =
  | { mode: 'existing'; key: string }
  | { mode: 'isolated'; prefix: string }
  | { mode: 'seeded'; prefix: string; seedFrom: string; anchorMessageId: string };

// ─── Delivery Strategy ────────────────────────────────────────────────────────

/** How to deliver the result */
export type DeliveryStrategy =
  | { mode: 'return' }
  | { mode: 'channel'; channel: string; target: string; replyTo?: string }
  | { mode: 'announce'; channel: string; to: string }
  | { mode: 'none' };

// ─── Priority ─────────────────────────────────────────────────────────────────

/** Priority levels — lower number = higher priority */
export enum OperationPriority {
  /** Human message in active conversation */
  INTERACTIVE = 0,
  /** Passive bot message that triggered group restart */
  GROUP_RESTART = 1,
  /** Sub-agent send (human waiting for response) */
  SUBAGENT_SEND = 2,
  /** Mesh task from peer runtime */
  MESH_TASK = 3,
  /** Sub-agent spawn (background work) */
  SUBAGENT_SPAWN = 4,
  /** Scheduled job */
  SCHEDULED = 5,
  /** Heartbeat / maintenance */
  HEARTBEAT = 6,
}

// ─── Session Cleanup ──────────────────────────────────────────────────────────

/**
 * Session cleanup after operation completes.
 * - dispose:  Delete session immediately
 * - ttl:      Keep for ttlMinutes (default 5), then dispose
 * - keep:     Keep indefinitely (for chains, follow-ups)
 */
export type SessionCleanup =
  | { mode: 'dispose' }
  | { mode: 'ttl'; minutes?: number }
  | { mode: 'keep' };

// ─── Operation Descriptor ─────────────────────────────────────────────────────

/** The core operation descriptor. Self-contained description of inference work. */
export interface OperationDescriptor {
  /** Who created this operation */
  source: OperationSource;

  /** Human-readable label for logging/observability */
  label: string;

  /** Session setup strategy */
  session: SessionStrategy;

  /** The message to inject as user content. If omitted, no message is injected
   *  (caller is responsible for adding messages to the session beforehand). */
  message?: string | MessageContent;

  /**
   * Called when the operation STARTS executing (after session setup), to add
   * the caller's messages to history. Use this instead of appending before
   * submit(): a message appended early is visible to whatever op is already
   * running in the session, which may answer it, leaving this op with nothing
   * to answer (Anthropic then rejects the request as assistant prefill).
   */
  prepareMessages?: () => void | Promise<void>;

  /** Model override (falls back to agent config default) */
  model?: string;

  /**
   * Thinking configuration override.
   * When provided, enables/configures internal chain-of-thought reasoning.
   */
  thinking?: {
    enabled: boolean;
    budgetTokens: number;
    mode?: 'extended' | 'adaptive';
    effort?: 'low' | 'medium' | 'high' | 'xhigh' | 'max';
  };

  /** Max output tokens override */
  maxTokens?: number;

  /** Whether to stream (emit InferenceChunkEvents) */
  streaming?: boolean;

  /** Whether tools are available (default: true) */
  tools?: boolean;

  /** Max tool iterations override */
  maxIterations?: number;

  /** Execution priority */
  priority: OperationPriority;

  /** How to deliver the result */
  delivery: DeliveryStrategy;

  /** Session cleanup strategy (default: ttl for isolated/seeded, keep for existing) */
  cleanup?: SessionCleanup;

  /** Timeout in seconds (0 = no timeout) */
  timeoutSeconds?: number;

  /** Cancellation callback — checked between inference loop iterations */
  isCancelled?: () => boolean;

  /** AbortSignal for killing in-flight API streams */
  abortSignal?: AbortSignal;

  /** Progress callback (resets iteration budget when returns true) */
  onProgress?: (toolName: string, args: any) => boolean;

  /**
   * Check for pending messages mid-tool-chain.
   * - `true`: executor uses its own operation-queue check
   * - `() => boolean`: custom check function (e.g. session state message queue)
   */
  checkPendingMessages?: boolean | (() => boolean);

  /** Metadata — passed through to events, available to delivery routing */
  metadata?: Record<string, unknown>;

  /**
   * Called if the context ceiling fires during this operation (the response
   * will then be a forced progress summary, not a final answer).
   */
  onContextCeiling?: () => void;

  /** Override the forced-summary instructions used at the context ceiling. */
  contextCeilingInstructions?: string;
}

// ─── Operation (with ID) ──────────────────────────────────────────────────────

/** An operation with a generated ID, ready for execution. */
export interface Operation extends OperationDescriptor {
  /** Unique operation ID — generated by the executor on submit */
  id: string;
}

// ─── Result ───────────────────────────────────────────────────────────────────

export type OperationStatus = 'complete' | 'error' | 'cancelled' | 'timeout';

export interface OperationResult {
  /** Operation ID */
  operationId: string;

  /** Resolved session key */
  sessionKey: string;

  /** Model response text */
  response: string;

  /** Completion status */
  status: OperationStatus;

  /** Error message if status is 'error' */
  error?: string;

  /**
   * True when the op was skipped without calling the model because history
   * already ended with a final assistant reply (nothing new to answer).
   */
  skipped?: boolean;

  /** Duration in milliseconds */
  durationMs?: number;
}

// ─── Chain Types ──────────────────────────────────────────────────────────────

/**
 * Operation chain — structured sequence where each step's output
 * feeds the next step's input. The coroutine model.
 */
export interface OperationChain {
  /** Human-readable label */
  label: string;

  /** Ordered steps. Each step can reference prior step results via template. */
  steps: OperationChainStep[];

  /** What to do with the final step's result */
  delivery: DeliveryStrategy;

  /** Metadata for the whole chain */
  metadata?: Record<string, unknown>;
}

/**
 * A single step in an operation chain.
 *
 * The messageTemplate supports interpolation:
 *   ${input}             — original chain input
 *   ${steps[0].response} — full response text from step 0
 *   ${steps[N].response} — full response text from step N
 */
export interface OperationChainStep {
  /** Step label for logging */
  label: string;

  /** Target peer (if cross-runtime) or 'local' */
  target: string | 'local';

  /** Task type (resolved by TaskRegistry on target) */
  taskType?: string;

  /** Message template with interpolation support */
  messageTemplate: string;

  /** Session strategy for this step */
  session: SessionStrategy;

  /** Priority for this step */
  priority: OperationPriority;

  /** Model override for this step */
  model?: string;
}

export interface ChainResult {
  /** Chain ID */
  chainId: string;

  /** Results from each step, in order */
  steps: OperationResult[];

  /** Overall status */
  status: 'complete' | 'error';

  /** If error, which step failed */
  failedStep?: number;
}

// ─── Errors ───────────────────────────────────────────────────────────────────

export type OperationErrorCode =
  | 'SESSION_NOT_FOUND'
  | 'ANCHOR_NOT_FOUND'
  | 'TIMEOUT'
  | 'CANCELLED'
  | 'BACKPRESSURE'
  | 'ITERATION_LIMIT';

/** Typed operation error — carries a code the caller can match on */
export class OperationError extends Error {
  readonly name = 'OperationError';

  constructor(
    readonly operationId: string,
    readonly code: OperationErrorCode,
    message: string,
  ) {
    super(message);
  }
}
