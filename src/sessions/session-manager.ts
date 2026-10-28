/**
 * src/sessions/session-manager.ts
 *
 * SessionManager — the primary interface for all session operations.
 *
 * Responsibilities:
 * - getOrCreate: load from disk or create fresh, with in-memory cache
 * - addMessage: estimate tokens, append to store, update metadata, emit bus flags
 * - getHistory: return message slice for model context building
 * - getTokenBudget: report used/limit/remaining token counts
 * - shouldCompact: test if the session is approaching the context window limit
 * - compact: delegate to Compactor, then rewrite session, emit compaction event
 *
 * Design notes:
 * - In-memory cache (Map) avoids repeated disk reads within a process lifecycle
 * - Cache is updated on every addMessage so it stays authoritative
 * - emitSync is used for StateChangeFlag.SESSION notifications — fire-and-forget
 *   because message persistence is synchronous and ordering with handlers isn't critical
 * - compact() is async because it calls the model router for summarisation
 * - No singleton — instantiate per process. Test isolation is trivial.
 */

import { EventBus, StateChangeFlag, markDirty } from '../core/index.js';
import type { Session, SessionMessage, SessionConfig } from './types.js';
import { SessionStore } from './session-store.js';
import { TokenEstimator } from './token-estimator.js';
import { Compactor } from './compactor.js';
import { SessionCreatedEvent, SessionArchivedEvent } from './session-events.js';
import { repairHistory } from './repair.js';
import type { ModelRouter } from '../providers/index.js';

// ─── SessionManager ────────────────────────────────────────────────────────────

export class SessionManager {
  /** In-memory session cache — keyed by session key */
  private readonly cache = new Map<string, Session>();

  constructor(
    private readonly store: SessionStore,
    private readonly estimator: TokenEstimator,
    private readonly bus: EventBus,
    private readonly config: SessionConfig,
  ) {}

  // ─── Get or Create ──────────────────────────────────────────────────────────

  /**
   * Load an existing session or create a new one.
   *
   * First call for a given key: load from disk → cache → return.
   * Subsequent calls: return from cache directly.
   * Brand new session: create on disk → cache → emit SessionCreatedEvent → return.
   */
  getOrCreate(key: string, agentId: string): Session {
    // Return from cache if already loaded
    const cached = this.cache.get(key);
    if (cached !== undefined) return cached;

    // Try to load from disk
    const existing = this.store.load(key);
    if (existing !== null) {
      // Repair any orphaned tool_use blocks (e.g. from a mid-inference restart)
      const { messages: repairedMessages, repaired } = repairHistory(existing.messages);
      if (repaired) {
        console.warn(
          `[session-manager] repaired orphaned tool_use blocks in session '${key}' — ` +
          `injected synthetic tool_result messages to satisfy provider constraints`,
        );
        existing.messages = repairedMessages;
        existing.metadata.messageCount = repairedMessages.length;
        existing.metadata.totalTokens = this.estimator.estimateMessages(repairedMessages);
        // Persist the repair so we don't repeat it next load
        this.store.save(key, existing);
      }
      this.cache.set(key, existing);
      return existing;
    }

    // Create a new session
    const session = this.store.create(key, agentId);
    this.cache.set(key, session);

    this.bus.emitSync(new SessionCreatedEvent(key, agentId, 'session-manager'));

    return session;
  }

  // ─── Add Message ────────────────────────────────────────────────────────────

  /**
   * Add a message to a session.
   *
   * Computes tokenEstimate, assigns an id and timestamp, appends to the JSONL
   * store, updates in-memory metadata, and emits a StateChangeFlag.SESSION
   * dirty notification on the event bus.
   *
   * Throws if the session doesn't exist (call getOrCreate first).
   *
   * @param key     Session key
   * @param message Partial message (id, timestamp, tokenEstimate are generated here)
   * @returns       The fully-formed SessionMessage that was persisted
   */
  addMessage(
    key: string,
    message: Omit<SessionMessage, 'id' | 'timestamp' | 'tokenEstimate'>,
  ): SessionMessage {
    const session = this.cache.get(key);
    if (session === undefined) {
      throw new Error(
        `SessionManager: session '${key}' not found — call getOrCreate first`,
      );
    }

    const tokenEstimate = this.estimator.estimate(message.content);

    const fullMessage: SessionMessage = {
      ...message,
      id: crypto.randomUUID(),
      timestamp: Date.now(),
      tokenEstimate,
    };

    // Persist to JSONL (append-only)
    // Disk failures are non-fatal — in-memory state remains authoritative.
    // Session will be re-persisted on next successful write or compaction.
    try {
      this.store.append(key, fullMessage);
    } catch (err) {
      console.error(`[session-manager] failed to persist message to disk for ${key}:`, err);
    }

    // Update in-memory session (always — even if disk write failed)
    session.messages.push(fullMessage);
    session.lastActiveAt = fullMessage.timestamp;
    session.metadata.totalTokens += tokenEstimate;
    session.metadata.messageCount += 1;

    // Keep meta sidecar in sync
    try {
      this.store.saveMeta(key, session);
    } catch (err) {
      console.error(`[session-manager] failed to persist metadata for ${key}:`, err);
    }

    // Notify subsystems that session state changed
    let flags = StateChangeFlag.NONE;
    flags = markDirty(flags, StateChangeFlag.SESSION);
    this.bus.emitSync(new SessionStateDirtyEvent(key, flags, 'session-manager'));

    return fullMessage;
  }

  // ─── Pop Messages ──────────────────────────────────────────────────────────

  /**
   * Remove the last N messages from a session. Used for rollback when
   * context overflow is detected (prompt too long) — the offending messages
   * need to be removed so the session can recover.
   *
   * Mutates in-memory state and does a full JSONL rewrite (same as compaction).
   * Returns the removed messages for logging/diagnostics.
   */
  popMessages(key: string, count: number): SessionMessage[] {
    const session = this.cache.get(key);
    if (session === undefined) {
      throw new Error(
        `SessionManager: session '${key}' not found — cannot pop messages`,
      );
    }

    if (count <= 0 || session.messages.length === 0) return [];

    const actualCount = Math.min(count, session.messages.length);
    const removed = session.messages.splice(session.messages.length - actualCount, actualCount);

    // Recalculate metadata
    const tokenReduction = removed.reduce((sum, m) => sum + (m.tokenEstimate ?? 0), 0);
    session.metadata.totalTokens = Math.max(0, session.metadata.totalTokens - tokenReduction);
    session.metadata.messageCount = session.messages.length;
    session.metadata.lastKnownInputTokens = undefined; // Reset — will be recalibrated

    // Full rewrite — same as compaction
    this.store.save(key, session);

    return removed;
  }

  // ─── Save / Persist ─────────────────────────────────────────────────────────

  /**
   * Persist the current in-memory state of a session to disk.
   *
   * Used by repair logic that mutates session.messages directly (bypassing
   * addMessage) and needs to flush changes to disk immediately so they survive
   * crashes between the repair and the next addMessage call.
   */
  saveSession(key: string): void {
    const session = this.cache.get(key);
    if (session === null || session === undefined) return;
    this.store.save(key, session);
  }

  // ─── Get History ────────────────────────────────────────────────────────────

  /**
   * Return the message history for a session, optionally limited to the last N messages.
   *
   * Returns a shallow copy of the slice — callers cannot accidentally mutate
   * the in-memory session state.
   */
  getHistory(key: string, limit?: number): SessionMessage[] {
    const session = this.cache.get(key) ?? this.store.load(key);
    if (session === null) return [];

    const messages = session.messages;
    if (limit === undefined || limit >= messages.length) {
      return [...messages];
    }

    return messages.slice(messages.length - limit);
  }

  // ─── Token Budget ────────────────────────────────────────────────────────────

  /**
   * Return the current token budget for a session.
   * Uses lastKnownInputTokens (actual provider count) when available for accuracy.
   * Falls back to heuristic totalTokens estimate.
   */
  getTokenBudget(key: string): { used: number; limit: number; remaining: number } {
    const session = this.cache.get(key) ?? this.store.load(key);
    const used = session?.metadata.lastKnownInputTokens ?? session?.metadata.totalTokens ?? 0;
    const limit = this.config.contextWindow;
    return { used, limit, remaining: Math.max(0, limit - used) };
  }

  // ─── Update Token Usage (from provider response) ─────────────────────────────

  /**
   * Record actual input token count from a provider's inference response.
   *
   * This is the ground-truth token count (e.g. Anthropic's usage.input_tokens)
   * which includes everything: system prompt tiers, tool schemas, and all messages.
   * Used by shouldCompact() for accurate compaction decisions instead of relying
   * solely on the chars/4 heuristic which systematically underestimates.
   *
   * @param key           Session key
   * @param inputTokens   Actual input token count from the provider
   */
  updateTokenUsage(key: string, inputTokens: number): void {
    const session = this.cache.get(key);
    if (session === undefined) return;

    session.metadata.lastKnownInputTokens = inputTokens;

    // Persist updated metadata
    try {
      this.store.saveMeta(key, session);
    } catch (err) {
      console.error(`[session-manager] failed to persist token usage for ${key}:`, err);
    }
  }

  /**
   * Set the measured system prompt overhead (tokens consumed by system prompt
   * tiers + tool schemas — everything that is NOT conversation messages).
   *
   * This must be computed externally (e.g. by the context builder measuring
   * tier sizes) rather than derived from the gap between real and heuristic
   * token counts, because the chars/4 heuristic systematically underestimates
   * and the gap drifts upward over compaction cycles.
   */
  setSystemPromptOverhead(key: string, overhead: number): void {
    const session = this.cache.get(key);
    if (session === undefined) return;
    session.metadata.systemPromptOverhead = overhead;
  }

  // ─── Should Compact ──────────────────────────────────────────────────────────

  /**
   * Returns true when the session's token usage exceeds the soft threshold.
   *
   * Uses lastKnownInputTokens (actual provider count) when available, which
   * includes system prompt, tool schemas, and all messages. Falls back to
   * the heuristic totalTokens estimate otherwise.
   *
   * Compaction has a cooldown: won't re-trigger within 60 seconds of the last
   * compaction to prevent loops when overhead is a large fraction of the window.
   *
   * Callers should call compact() when this returns true.
   */
  shouldCompact(key: string): boolean {
    const session = this.cache.get(key) ?? this.store.load(key);
    if (session === null) return false;

    // Cooldown: don't re-compact within 60 seconds of last compaction.
    // This prevents loops when system prompt overhead is large.
    const COMPACTION_COOLDOWN_MS = 60_000;
    if (session.metadata.lastCompactedAt !== undefined) {
      if (Date.now() - session.metadata.lastCompactedAt < COMPACTION_COOLDOWN_MS) {
        return false;
      }
    }

    const threshold = this.config.contextWindow * this.config.softThreshold;

    // Use real token count from provider when available.
    // Compare the FULL input (system prompt + tools + messages) against threshold.
    // The compactor is responsible for making the result fit by using an
    // overhead-aware preservation budget.
    const lastKnown = session.metadata.lastKnownInputTokens;
    if (lastKnown !== undefined) {
      return lastKnown > threshold;
    }

    // Fallback to heuristic
    return session.metadata.totalTokens > threshold;
  }

  // ─── Compact ─────────────────────────────────────────────────────────────────

  /**
   * Compact a session by summarising old messages and keeping recent ones.
   *
   * Delegates to Compactor for the strategy. After compaction:
   * - The session's message array is replaced with [summary, ...recent]
   * - The full JSONL file is rewritten (this is the only rewrite path)
   * - Metadata is updated and persisted
   * - SessionCompactedEvent is emitted on the bus (by Compactor)
   *
   * Throws if the session doesn't exist.
   */
  async compact(key: string, router: ModelRouter): Promise<void> {
    const session = this.cache.get(key);
    if (session === undefined) {
      throw new Error(
        `SessionManager: cannot compact session '${key}' — not found in cache`,
      );
    }

    const compactor = new Compactor(this.bus, this.config);
    const result = await compactor.compact(session, router);

    // compactor.compact() mutates session.messages in place and
    // has already emitted SessionCompactedEvent — just persist the result
    session.metadata.compactionCount += 1;
    session.metadata.lastCompactedAt = Date.now();
    session.metadata.totalTokens = this.estimator.estimateMessages(session.messages);
    session.metadata.messageCount = session.messages.length;
    // Reset lastKnownInputTokens — the compacted session is smaller now.
    // Next inference will set this to the real count again.
    session.metadata.lastKnownInputTokens = undefined;

    // Full rewrite — the only time we do this
    this.store.save(key, session);

    void result; // result is used by Compactor internally; we acknowledge it here
  }

  // ─── Strip Processed Images ──────────────────────────────────────────────────

  /**
   * Replace base64 image data in processed messages with lightweight text stubs.
   *
   * "Processed" means the model has already seen and responded to the image —
   * the base64 is dead weight on every subsequent inference call.
   *
   * Strategy:
   * - Walk backwards through history to find ContentPart[] messages with images
   * - Only strip if a later assistant message exists (proof the model consumed it)
   * - Replace the ContentPart[] with a plain text description
   * - Recalculate token estimates and rewrite session to disk
   *
   * Returns the number of images stripped, or 0 if nothing changed.
   */
  stripProcessedImages(key: string): number {
    const session = this.cache.get(key);
    if (session === undefined) return 0;

    let stripped = 0;
    let sawAssistantResponse = false;

    // Walk backwards: once we see an assistant message, any earlier image
    // messages have been "consumed" by the model.
    for (let i = session.messages.length - 1; i >= 0; i--) {
      const msg = session.messages[i];

      if (msg.role === 'assistant' && typeof msg.content === 'string' && msg.content.length > 0) {
        sawAssistantResponse = true;
        continue;
      }

      // Only strip images in messages the model has already responded to
      if (!sawAssistantResponse) continue;

      if (msg.role === 'user' && Array.isArray(msg.content)) {
        const hasImage = msg.content.some((p) => p.type === 'image');
        if (!hasImage) continue;

        // Build a text summary of the stripped content
        const textParts: string[] = [];
        let imageCount = 0;
        let totalImageBytes = 0;

        for (const part of msg.content) {
          if (part.type === 'text' && part.text) {
            textParts.push(part.text);
          } else if (part.type === 'image') {
            imageCount++;
            const b64Len = part.imageBase64?.length ?? 0;
            const rawBytes = Math.floor(b64Len * 3 / 4);
            totalImageBytes += rawBytes;
            const sizeStr = rawBytes > 1024
              ? `${(rawBytes / 1024).toFixed(0)}KB`
              : `${rawBytes}B`;
            textParts.push(`[Image: ${part.mimeType ?? 'image/jpeg'}, ~${sizeStr} — already analyzed]`);
          }
        }

        // Replace content with plain text
        const newContent = textParts.join('\n');
        msg.content = newContent;

        // Recalculate token estimate for this message
        const newEstimate = this.estimator.estimate(newContent);
        const oldEstimate = msg.tokenEstimate;
        msg.tokenEstimate = newEstimate;

        // Update running total
        session.metadata.totalTokens += (newEstimate - oldEstimate);
        stripped += imageCount;
      }
    }

    if (stripped > 0) {
      // Rewrite session to disk (images are gone from in-memory, persist that)
      try {
        this.store.save(key, session);
        console.log(
          `[session-manager] stripped ${stripped} processed image(s) from session ${key}`,
        );
      } catch (err) {
        console.error(`[session-manager] failed to persist image-stripped session ${key}:`, err);
      }
    }

    return stripped;
  }

  // ─── Quarantine (safe mode) ───────────────────────────────────────────────

  /**
   * Move every non-system message out of the live session into a quarantine
   * file, leaving [system prompt, runtime note]. Used when the accumulated
   * context trips a provider classifier (refusal) or the model is stuck
   * emitting empty turns. Nothing is deleted — see restoreQuarantine().
   *
   * @param keepLastUser  re-append the most recent real user message after the
   *                      note, so the retry still answers what was asked.
   */
  quarantine(
    key: string,
    reason: string,
    opts: { keepLastUser?: boolean } = {},
  ): { file: string; count: number; lastUser?: SessionMessage } | null {
    const session = this.cache.get(key) ?? this.store.load(key) ?? undefined;
    if (!session) return null;

    const system = session.messages.filter((m) => m.role === 'system');
    const rest = session.messages.filter((m) => m.role !== 'system');
    if (rest.length === 0) return null;

    let lastUser: SessionMessage | undefined;
    if (opts.keepLastUser) {
      for (let i = rest.length - 1; i >= 0; i--) {
        const m = rest[i]!;
        const text = typeof m.content === 'string' ? m.content : '';
        if (m.role === 'user' && !text.startsWith('[runtime]')) { lastUser = m; break; }
      }
    }

    const file = this.store.writeQuarantine(key, rest, reason);
    const noteText =
      `[runtime] SAFE MODE: ${rest.length} prior messages were quarantined at ${new Date().toISOString()} ` +
        `(${reason}). You have no conversation history before this point; memory files and tools ` +
        `still work. Don't guess at what was said. If you need it, ask, or recall from memory. ` +
        `The user can restore it with /unquarantine.`;
    const note: SessionMessage = {
      role: 'user',
      content: noteText,
      id: crypto.randomUUID(),
      timestamp: Date.now(),
      tokenEstimate: this.estimator.estimate(noteText),
    };
    session.messages = [...system, note, ...(lastUser ? [lastUser] : [])];
    session.metadata.messageCount = session.messages.length;
    session.metadata.lastKnownInputTokens = undefined;
    session.metadata.totalTokens = session.messages.reduce((s, m) => s + (m.tokenEstimate ?? 0), 0);
    this.cache.set(key, session);
    this.store.save(key, session);
    return { file, count: rest.length, lastUser };
  }

  /**
   * Restore the most recent quarantine file: quarantined messages go back in
   * front of anything added since (minus the SAFE MODE note). Returns count
   * restored, or null if there's nothing to restore.
   */
  restoreQuarantine(key: string): { file: string; count: number } | null {
    const q = this.store.latestQuarantine(key);
    if (!q) return null;
    const session = this.cache.get(key) ?? this.store.load(key) ?? undefined;
    if (!session) return null;

    const system = session.messages.filter((m) => m.role === 'system');
    const since = session.messages.filter((m) => {
      if (m.role === 'system') return false;
      const t = typeof m.content === 'string' ? m.content : '';
      return !t.startsWith('[runtime] SAFE MODE');
    });
    const { messages: repaired } = repairHistory([...system, ...q.messages, ...since]);
    session.messages = repaired;
    session.metadata.messageCount = repaired.length;
    session.metadata.lastKnownInputTokens = undefined;
    this.cache.set(key, session);
    this.store.save(key, session);
    this.store.markQuarantineRestored(q.file);
    return { file: q.file, count: q.messages.length };
  }

  // ─── Archive ─────────────────────────────────────────────────────────────────

  /**
   * Archive a session — moves it to the archive directory and removes from cache.
   * Emits SessionArchivedEvent.
   */
  archive(key: string): void {
    this.store.archive(key);
    this.cache.delete(key);
    this.bus.emitSync(new SessionArchivedEvent(key, 'session-manager'));
  }
}

// ─── Internal Event ───────────────────────────────────────────────────────────

/**
 * Internal event: notifies subscribers that session state flags changed.
 * Not exported from the sessions barrel — internal dispatch mechanism.
 * Consumers that need coarse "session changed" signals subscribe to this.
 */
import { BaseEvent } from '../core/index.js';

class SessionStateDirtyEvent extends BaseEvent {
  static readonly eventName = 'SessionStateDirty';

  constructor(
    readonly sessionKey: string,
    readonly flags: StateChangeFlag,
    source: string,
  ) {
    super(source, sessionKey);
  }
}

export type { SessionStateDirtyEvent };
