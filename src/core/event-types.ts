/**
 * src/core/event-types.ts
 *
 * Core event class definitions for Eta.
 *
 * Design rules:
 * - Events are data-only; no business logic lives here
 * - Each class extends BaseEvent and declares a static eventName for debugging
 * - Constructor params are the event's data payload; source and sessionKey
 *   are always the last two params (following BaseEvent's constructor)
 * - All payload fields are readonly to prevent accidental mutation by handlers
 *
 * Adding a new event type:
 *   1. Define a class here extending BaseEvent
 *   2. Export it from src/core/index.ts
 *   3. That's it — no registration step needed
 */

import { BaseEvent } from './events.js';

// ─── Multi-Modal Content ──────────────────────────────────────────────────────

/**
 * A single part in a multi-modal message.
 * Text parts carry the message text; image parts carry base64-encoded image data.
 */
export interface ContentPart {
  type: 'text' | 'image';
  /** For type: 'text' — the text content */
  text?: string;
  /** For type: 'image' — base64-encoded image bytes */
  imageBase64?: string;
  /** For type: 'image' — MIME type, e.g. "image/jpeg" */
  mimeType?: string;
}

/**
 * Message content — either a plain string (text-only) or an array of parts
 * for multi-modal messages (text + images).
 *
 * The string form is the default for backwards compatibility.
 * The array form is used when a message carries image attachments.
 */
export type MessageContent = string | ContentPart[];

/**
 * Extract plain text from a message content value, ignoring image parts.
 * Use this anywhere that needs a string representation of the content
 * (e.g. token estimation, compaction summaries, logging).
 */
export function messageToText(content: MessageContent): string {
  if (typeof content === 'string') return content;
  return content
    .filter((p) => p.type === 'text')
    .map((p) => p.text ?? '')
    .join('');
}

// ─── Media Attachment ─────────────────────────────────────────────────────────

/** Attached media payload. Mirrors the architecture doc's media-as-first-class pattern. */
export interface MediaAttachment {
  /** MIME type, e.g. "audio/ogg", "image/jpeg" */
  type: string;
  /** Raw bytes */
  data: Buffer;
  /** Original filename, if available */
  filename?: string;
  /** Platform-specific file identifier for re-fetching (e.g. Telegram file_id) */
  fileId?: string;
}

// ─── Inbound / Outbound Messages ──────────────────────────────────────────────

/** External message arriving on any channel */
export class MessageReceivedEvent extends BaseEvent {
  static readonly eventName = 'MessageReceived';

  /**
   * When true, the message is added to session history but does NOT trigger
   * an inference turn. Used for bot-to-bot messages in group chats — the
   * context is available if referenced later, but no automatic response.
   */
  passive: boolean = false;

  /** Human-readable sender name (e.g. "Maldaris", "Sea") for group chat context */
  displayName?: string;

  constructor(
    /** Channel identifier, e.g. "telegram", "shortwave" */
    readonly channel: string,
    /** Platform-specific user identifier */
    readonly userId: string,
    /** Text content of the message */
    readonly content: string,
    /** Optional media attachment */
    readonly media: MediaAttachment | undefined,
    /** Message ID being replied to, if any */
    readonly replyTo: string | undefined,
    source: string,
    sessionKey?: string,
  ) {
    super(source, sessionKey);
  }
}

/**
 * Outbound message to be sent on a channel.
 * The watchdog pattern targets this event: it can call replaceWith() to
 * substitute a redacted version before the channel plugin sends it.
 */
export class MessageSendEvent extends BaseEvent {
  static readonly eventName = 'MessageSend';

  constructor(
    readonly channel: string,
    readonly userId: string,
    readonly content: string,
    readonly media: MediaAttachment | undefined,
    /**
     * Optional content classification tag (e.g. "sensitive", "redacted").
     * Populated by the watchdog or content classifier if applicable.
     */
    readonly classification: string | undefined,
    source: string,
    sessionKey?: string,
  ) {
    super(source, sessionKey);
  }
}

// ─── Inference ────────────────────────────────────────────────────────────────

/** Single message in the conversation history sent to a model */
export interface ConversationMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  /** Text or multi-modal content. Use messageToText() when a string is required. */
  content: MessageContent;
  toolCallId?: string;
  name?: string;
}

/** Tool definition passed to an LLM */
export interface ToolDefinition {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

/** Request to run inference on a conversation */
export class InferenceRequestEvent extends BaseEvent {
  static readonly eventName = 'InferenceRequest';

  constructor(
    // Fix #3: sessionKey is NOT re-declared readonly here — BaseEvent already
    // owns that field. Passing it to super() sets the one canonical field.
    sessionKey: string,
    readonly messages: ConversationMessage[],
    readonly tools: ToolDefinition[] | undefined,
    /** Model identifier override. Undefined = use session default. */
    readonly model: string | undefined,
    source: string,
  ) {
    super(source, sessionKey);
  }
}

/** Complete inference response from a model */
export class InferenceResponseEvent extends BaseEvent {
  static readonly eventName = 'InferenceResponse';

  constructor(
    readonly sessionKey: string,
    readonly content: string,
    readonly toolCalls: ToolCall[] | undefined,
    source: string,
  ) {
    super(source, sessionKey);
  }
}

/** Streaming chunk from an inference response (token-by-token) */
export class InferenceChunkEvent extends BaseEvent {
  static readonly eventName = 'InferenceChunk';

  constructor(
    readonly sessionKey: string,
    /** Incremental text delta for this chunk */
    readonly delta: string,
    source: string,
  ) {
    super(source, sessionKey);
  }
}

// ─── Tool Execution ───────────────────────────────────────────────────────────

/** A tool call as parsed from an InferenceResponse */
export interface ToolCall {
  /** Tool call identifier (from the model) */
  id: string;
  /** Name of the tool */
  name: string;
  /** Parsed arguments */
  arguments: Record<string, unknown>;
}

/** Dispatch a tool for execution */
export class ToolCallEvent extends BaseEvent {
  static readonly eventName = 'ToolCall';

  constructor(
    readonly sessionKey: string,
    readonly tool: string,
    readonly params: Record<string, unknown>,
    source: string,
    /**
     * Assistant's inline text content from the same response that contained
     * this tool call. Present only on the first tool call of each inference
     * iteration, and only when the model emitted text alongside tool calls.
     * Channel plugins use this to show the model's reasoning in progress.
     */
    readonly content?: string,
  ) {
    super(source, sessionKey);
  }
}

/** Result from a tool execution */
export class ToolResultEvent extends BaseEvent {
  static readonly eventName = 'ToolResult';

  constructor(
    readonly sessionKey: string,
    readonly tool: string,
    /** Serializable result payload */
    readonly result: unknown,
    /** Error message if the tool failed; undefined on success */
    readonly error: string | undefined,
    source: string,
  ) {
    super(source, sessionKey);
  }
}

// ─── Scheduler ────────────────────────────────────────────────────────────────

/** Fired by the scheduler when a cron job triggers */
export class SchedulerFiredEvent extends BaseEvent {
  static readonly eventName = 'SchedulerFired';

  constructor(
    readonly jobId: string,
    /** Human-readable task description or serialized task payload */
    readonly task: string,
    source: string,
  ) {
    super(source);
  }
}

// ─── Module Lifecycle (M8/M9) ─────────────────────────────────────────────────

/**
 * Emitted by the runtime when a dynamic module is successfully loaded.
 * The watchdog reads the module-load-journal file directly (not this event),
 * but M9 should also emit this event for observability.
 */
export class ModuleLoadedEvent extends BaseEvent {
  static readonly eventName = 'ModuleLoaded';
  constructor(
    readonly moduleId: string,
    readonly source: string,
    sessionKey: string,
    eventSource: string,
  ) { super(eventSource, sessionKey); }
}

/**
 * Emitted by the runtime when a dynamic module is unloaded (cleanly or forced).
 */
export class ModuleUnloadedEvent extends BaseEvent {
  static readonly eventName = 'ModuleUnloaded';
  constructor(
    readonly moduleId: string,
    readonly reason: string,
    sessionKey: string,
    eventSource: string,
  ) { super(eventSource, sessionKey); }
}

// ─── Inference Cancelled ──────────────────────────────────────────────────────

/**
 * Emitted when inference is cancelled via /stop or programmatic cancellation.
 * Channel plugins should clear any streaming/progress state for this session.
 * The agent runtime runs session repair before emitting this event.
 */
export class InferenceCancelledEvent extends BaseEvent {
  static readonly eventName = 'InferenceCancelled';

  constructor(
    /** Channel the session belongs to (e.g. "telegram") */
    readonly channel: string,
    /** User ID for chat resolution */
    readonly userId: string,
    source: string,
    sessionKey?: string,
  ) {
    super(source, sessionKey);
  }
}

// ─── PES (Privileged Execution Service) ───────────────────────────────────────

/**
 * Callback from PES approval buttons in Telegram.
 * Routed out-of-band so it never enters the inference pipeline.
 * The pes-client module subscribes to this event and relays to the PES daemon.
 */
export class PesCallbackEvent extends BaseEvent {
  static readonly eventName = 'PesCallback';

  constructor(
    /** 'approve' or 'deny' */
    readonly action: string,
    /** PES request ID from the callback data */
    readonly requestId: string,
    /** Telegram user ID of the approver */
    readonly userId: number,
    /** Telegram chat ID */
    readonly chatId: number,
    /** Message ID of the approval message */
    readonly messageId?: number,
    source: string = 'telegram-plugin',
  ) {
    super(source);
  }
}

// ─── Error ────────────────────────────────────────────────────────────────────

/** Severity levels for error events */
export type ErrorSeverity = 'debug' | 'info' | 'warn' | 'error' | 'fatal';

/**
 * Scoped error event. Errors are never allowed to cross session boundaries
 * implicitly — the sessionKey field scopes them to the originating session.
 * Monitoring systems can subscribe with subscribeAll() to observe all errors.
 */
export class ErrorEvent extends BaseEvent {
  static readonly eventName = 'Error';

  constructor(
    /** Which component produced the error */
    readonly errorSource: string,
    readonly error: Error | string,
    readonly severity: ErrorSeverity,
    source: string,
    sessionKey?: string,
  ) {
    super(source, sessionKey);
  }
}
