/**
 * src/sessions/session-events.ts
 *
 * Session lifecycle events for Eta.
 *
 * These extend BaseEvent following the same patterns established in M0:
 * - Data-only — no business logic
 * - Static eventName for debug logging
 * - Constructor payload fields are readonly; source + sessionKey last
 *
 * Events are emitted by SessionManager (created, archived) and Compactor
 * (compacted). They allow other subsystems (monitoring, analytics, UI layers)
 * to react to session lifecycle changes without coupling to session internals.
 */

import { BaseEvent } from '../core/index.js';

// ─── Session Created ──────────────────────────────────────────────────────────

/**
 * Emitted when a new session is created for the first time.
 * Not emitted when an existing session is loaded from disk.
 */
export class SessionCreatedEvent extends BaseEvent {
  static readonly eventName = 'SessionCreated';

  constructor(
    /** The canonical session key, e.g. "main:telegram:123456789" */
    readonly sessionKey: string,
    /** The agent that owns this session */
    readonly agentId: string,
    source: string,
  ) {
    super(source, sessionKey);
  }
}

// ─── Session Compacted ────────────────────────────────────────────────────────

/**
 * Emitted after a session's message history has been compacted.
 * Carries the summary inserted and statistics about what was removed.
 */
export class SessionCompactedEvent extends BaseEvent {
  static readonly eventName = 'SessionCompacted';

  constructor(
    readonly sessionKey: string,
    /** The summary text that replaced the removed messages */
    readonly summary: string,
    /** Number of messages replaced by the summary */
    readonly removedCount: number,
    /** Number of recent messages preserved verbatim */
    readonly preservedCount: number,
    source: string,
  ) {
    super(source, sessionKey);
  }
}

// ─── Session Pre-Compaction ───────────────────────────────────────────────────

/**
 * Emitted BEFORE narrative layering runs, carrying the raw messages that are
 * about to be compressed or removed. Subscribers (e.g. Hindsight bridge) can
 * retain the full-fidelity content before it becomes one-liners/narrative.
 *
 * This fires after tool-sequence deletion but before any LLM summarization.
 * The messages here are clean text (user/assistant) that will be lost to
 * compaction. Retain them into long-term memory while they're still complete.
 */
export class SessionPreCompactionEvent extends BaseEvent {
  static readonly eventName = 'SessionPreCompaction';

  constructor(
    readonly sessionKey: string,
    /** Messages about to be compressed — full text, tools already stripped */
    readonly messages: SessionMessage[],
    /** How many messages total in the session before compaction */
    readonly totalMessageCount: number,
    source: string,
  ) {
    super(source, sessionKey);
  }
}

// ─── Session Archived ─────────────────────────────────────────────────────────

/**
 * Emitted when a session is archived (moved to the archive subdirectory).
 * The session is no longer active after this event.
 */
export class SessionArchivedEvent extends BaseEvent {
  static readonly eventName = 'SessionArchived';

  constructor(
    readonly sessionKey: string,
    source: string,
  ) {
    super(source, sessionKey);
  }
}

// ─── Session History Request ──────────────────────────────────────────────────

/**
 * Request for session history messages.
 * Responded to by SessionManager with SessionHistoryResponseEvent.
 */
export class SessionHistoryRequestEvent extends BaseEvent {
  static readonly eventName = 'SessionHistoryRequest';

  constructor(
    readonly sessionKey: string,
    source: string,
    /** Maximum number of recent messages to return (optional) */
    readonly limit?: number,
    /** Unique ID to correlate request with response */
    readonly requestId?: string,
  ) {
    super(source, sessionKey);
  }
}

// ─── Session History Response ─────────────────────────────────────────────────

import type { SessionMessage } from './types.js';

/**
 * Response to SessionHistoryRequestEvent containing message history.
 */
export class SessionHistoryResponseEvent extends BaseEvent {
  static readonly eventName = 'SessionHistoryResponse';

  constructor(
    readonly sessionKey: string,
    readonly messages: SessionMessage[],
    source: string,
    /** Request ID from the corresponding SessionHistoryRequestEvent */
    readonly requestId?: string,
  ) {
    super(source, sessionKey);
  }
}
