/**
 * src/sessions/session-state.ts
 *
 * ECS-style session state — all runtime state for a session lives here.
 *
 * Previously, session runtime state was scattered across multiple Maps/Sets
 * in AgentRuntime (inFlight, messageQueue, cancellationTokens, abortControllers,
 * groupDelayTimers, waitingForSubstance) and TelegramPlugin (activeStreams,
 * activeToolProgress, typingTimers). These parallel state stores, all keyed
 * by session strings, could get out of sync — causing cross-session leaks,
 * stale state, and debugging nightmares.
 *
 * Now: ONE SessionState per session key, with typed components. Any system
 * (runtime, channel plugin, relay) reads/writes components on the same entity.
 * No ambiguity about which session a piece of state belongs to.
 *
 * The SessionStateStore is a singleton shared across the runtime, passed to
 * any system that needs session runtime state.
 */

import type { MessageReceivedEvent } from '../core/event-types.js';

// ─── Component Types ──────────────────────────────────────────────────────────

/** Inference is currently running for this session */
export interface InferenceComponent {
  /** Whether inference is in-flight */
  active: boolean;
  /** Cancellation token — checked by InferenceLoop between iterations */
  cancellationToken: { cancelled: boolean };
  /** AbortController for killing in-flight API streams (group chat restart) */
  abortController?: AbortController;
}

/** Messages queued while inference is in-flight */
export interface MessageQueueComponent {
  events: MessageReceivedEvent[];
}

/** Group chat delay state — waiting for message burst to settle */
export interface GroupDelayComponent {
  /** The pending delay timer */
  timer: ReturnType<typeof setTimeout>;
  /** Whether we're waiting for the "real" message after a typing indicator */
  waitingForSubstance: boolean;
  /** How many times a restart has been deferred by new messages */
  restartDeferrals: number;
}

/** Telegram streaming state — progressive message display */
export interface TelegramStreamComponent {
  /** Chat ID the placeholder was sent to */
  chatId: number;
  /** Message ID of the streaming placeholder (0 = not yet sent) */
  messageId: number;
  /** Accumulated text content from InferenceChunkEvents */
  accumulated: string;
  /** Debounce timer for edit batching */
  timer: ReturnType<typeof setTimeout> | null;
}

/** Individual tool call progress entry */
export interface ToolProgressEntry {
  name: string;
  status: 'running' | 'done' | 'error';
  /** Brief result summary (truncated) */
  summary?: string;
}

/** A segment in the tool progress display — either narrative text or a tool entry */
export type ToolProgressSegment =
  | { kind: 'narrative'; text: string }
  | { kind: 'tool'; entry: ToolProgressEntry };

/** Telegram tool progress indicator state */
export interface TelegramToolProgressComponent {
  /** Chat ID the progress message was sent to */
  chatId: number;
  /** Message IDs of progress messages (may split across multiple when >4096 chars) */
  messageIds: number[];
  /** Character count of the current (latest) message's rendered content */
  currentMessageChars: number;
  /** Ordered segments: interleaved narrative blocks and tool entries */
  segments: ToolProgressSegment[];
  /** Timer for debouncing edits */
  timer: ReturnType<typeof setTimeout> | null;
  /**
   * @deprecated Use messageIds[messageIds.length - 1] instead. Kept for
   * backward compat during migration — will be removed next release.
   */
  messageId: number;
  /**
   * @deprecated Use segments filtered by kind === 'tool' instead.
   * Kept as a computed view for backward compat during migration.
   */
  tools: ToolProgressEntry[];
}

/** Buffered passive messages — held during active tool sequences to prevent interleaving */
export interface PassiveBufferComponent {
  /** Messages waiting to be flushed to the session after the current tool sequence completes */
  messages: Array<{ role: 'user'; content: string | import('../providers/types.js').ContentPart[] }>;
}

/** Telegram typing indicator state */
export interface TelegramTypingComponent {
  /** Chat ID where typing action is being sent */
  chatId: number;
  /** Interval timer for repeated sendChatAction calls */
  timer: ReturnType<typeof setInterval>;
}

// ─── Session State Entity ─────────────────────────────────────────────────────

/**
 * All runtime state for a single session. Each field is an optional component.
 * Missing component = that subsystem isn't active for this session.
 */
export interface SessionState {
  /** Canonical session key (entity ID) */
  readonly key: string;

  /** Whether this is a group session (derived from config, cached at creation) */
  readonly isGroup: boolean;

  /** Chat ID for this session (Telegram-specific, cached from first message) */
  chatId?: number;

  /** Inference state */
  inference?: InferenceComponent;

  /** Queued messages */
  queue?: MessageQueueComponent;

  /** Group chat delay */
  groupDelay?: GroupDelayComponent;

  /** Telegram streaming */
  telegramStream?: TelegramStreamComponent;

  /** Buffered passive messages (held during tool sequences) */
  passiveBuffer?: PassiveBufferComponent;

  /** Telegram tool progress */
  telegramToolProgress?: TelegramToolProgressComponent;

  /** Telegram typing indicator */
  telegramTyping?: TelegramTypingComponent;

  /** DM burst accumulation timer — debounces rapid message sequences */
  dmBurst?: DmBurstComponent;
}

/** DM burst accumulation — debounces rapid message sequences (e.g. Telegram split-paste) */
export interface DmBurstComponent {
  /** Timer that fires when the accumulation window expires */
  timer: ReturnType<typeof setTimeout>;
}

// ─── Session State Store ──────────────────────────────────────────────────────

/**
 * Central store for all session runtime state.
 * Singleton — created during boot, passed to all systems that need it.
 *
 * Thread-safe by construction: Node.js is single-threaded, and all access
 * is synchronous reads/writes to a Map.
 */
export class SessionStateStore {
  private readonly states = new Map<string, SessionState>();

  /** Group session keys — derived from chatRelay config at construction time */
  private readonly groupSessionKeys = new Set<string>();

  constructor(groupSessionKeys?: string[]) {
    if (groupSessionKeys) {
      for (const key of groupSessionKeys) {
        this.groupSessionKeys.add(key);
        // Also add with main: prefix
        this.groupSessionKeys.add(`main:${key}`);
      }
    }
  }

  /**
   * Get or create session state for a key.
   * Always returns a valid SessionState — creates on first access.
   */
  get(sessionKey: string): SessionState {
    let state = this.states.get(sessionKey);
    if (!state) {
      const bareKey = sessionKey.replace(/^main:/, '');
      state = {
        key: sessionKey,
        isGroup: this.groupSessionKeys.has(sessionKey) || this.groupSessionKeys.has(bareKey),
      };
      this.states.set(sessionKey, state);
    }
    return state;
  }

  /**
   * Check if a session has active inference.
   */
  isInFlight(sessionKey: string): boolean {
    return this.states.get(sessionKey)?.inference?.active === true;
  }

  /**
   * Check if a session is a group session.
   */
  isGroup(sessionKey: string): boolean {
    return this.get(sessionKey).isGroup;
  }

  /**
   * Start inference for a session. Returns the cancellation token.
   */
  startInference(sessionKey: string): InferenceComponent {
    const state = this.get(sessionKey);
    state.inference = {
      active: true,
      cancellationToken: { cancelled: false },
    };
    return state.inference;
  }

  /**
   * Start inference with an AbortController (for group sessions).
   */
  startInferenceWithAbort(sessionKey: string): InferenceComponent {
    const state = this.get(sessionKey);
    const controller = new AbortController();
    state.inference = {
      active: true,
      cancellationToken: { cancelled: false },
      abortController: controller,
    };
    return state.inference;
  }

  /**
   * End inference for a session. Clears inference component.
   */
  endInference(sessionKey: string): void {
    const state = this.states.get(sessionKey);
    if (state) {
      state.inference = undefined;
    }
  }

  /**
   * Cancel inference — sets cancellation flag and aborts controller.
   * Returns true if there was active inference to cancel.
   */
  cancelInference(sessionKey: string): boolean {
    const state = this.states.get(sessionKey);
    if (!state?.inference?.active) return false;

    state.inference.cancellationToken.cancelled = true;
    state.inference.abortController?.abort();
    return true;
  }

  /**
   * Abort inference (for group chat restart) — aborts the API stream
   * but doesn't mark as cancelled (the runtime will restart, not stop).
   */
  abortForRestart(sessionKey: string): boolean {
    const state = this.states.get(sessionKey);
    if (!state?.inference?.active) return false;

    state.inference.cancellationToken.cancelled = true;
    state.inference.abortController?.abort();
    state.inference.active = false;
    return true;
  }

  // ─── Message Queue ──────────────────────────────────────────────────────────

  /**
   * Queue a message for later processing.
   */
  enqueue(sessionKey: string, event: MessageReceivedEvent): number {
    const state = this.get(sessionKey);
    if (!state.queue) {
      state.queue = { events: [] };
    }
    state.queue.events.push(event);
    return state.queue.events.length;
  }

  /**
   * Dequeue the next message. Returns undefined if queue is empty.
   */
  dequeue(sessionKey: string): MessageReceivedEvent | undefined {
    const state = this.states.get(sessionKey);
    if (!state?.queue || state.queue.events.length === 0) return undefined;
    const event = state.queue.events.shift();
    if (state.queue.events.length === 0) {
      state.queue = undefined;
    }
    return event;
  }

  /**
   * Drain all queued messages.
   */
  drainQueue(sessionKey: string): MessageReceivedEvent[] {
    const state = this.states.get(sessionKey);
    if (!state?.queue) return [];
    const events = state.queue.events;
    state.queue = undefined;
    return events;
  }

  /**
   * Check if there are queued messages.
   */
  hasQueuedMessages(sessionKey: string): boolean {
    const state = this.states.get(sessionKey);
    return (state?.queue?.events.length ?? 0) > 0;
  }

  // ─── Group Delay ────────────────────────────────────────────────────────────

  /**
   * Set or reset the group delay timer.
   * Clears any existing timer before setting the new one.
   * Returns the delay in ms.
   */
  setGroupDelay(
    sessionKey: string,
    callback: () => void,
    delayMs?: number,
  ): number {
    const state = this.get(sessionKey);
    const delay = delayMs ?? 2000 + Math.random() * 3000;

    // Clear existing timer
    if (state.groupDelay) {
      clearTimeout(state.groupDelay.timer);
    }

    state.groupDelay = {
      timer: setTimeout(() => {
        // Clean up the component when timer fires
        const s = this.states.get(sessionKey);
        if (s) s.groupDelay = undefined;
        callback();
      }, delay),
      waitingForSubstance: state.groupDelay?.waitingForSubstance ?? false,
      restartDeferrals: state.groupDelay?.restartDeferrals ?? 0,
    };

    return Math.round(delay);
  }

  /**
   * Clear the group delay timer.
   */
  clearGroupDelay(sessionKey: string): void {
    const state = this.states.get(sessionKey);
    if (state?.groupDelay) {
      clearTimeout(state.groupDelay.timer);
      state.groupDelay = undefined;
    }
  }

  /**
   * Set/get the "waiting for substance" flag (typing indicator received).
   */
  setWaitingForSubstance(sessionKey: string, waiting: boolean): void {
    const state = this.get(sessionKey);
    if (state.groupDelay) {
      state.groupDelay.waitingForSubstance = waiting;
    } else if (waiting) {
      // Create a placeholder groupDelay component just for the flag
      // Timer will never fire — we'll clear it when substance arrives
      state.groupDelay = {
        timer: setTimeout(() => {}, 0),
        waitingForSubstance: true,
        restartDeferrals: 0,
      };
    }
  }

  isWaitingForSubstance(sessionKey: string): boolean {
    return this.states.get(sessionKey)?.groupDelay?.waitingForSubstance === true;
  }

  /**
   * Increment the restart deferral counter and return the new count.
   */
  incrementRestartDeferrals(sessionKey: string): number {
    const state = this.get(sessionKey);
    if (state.groupDelay) {
      state.groupDelay.restartDeferrals = (state.groupDelay.restartDeferrals ?? 0) + 1;
      return state.groupDelay.restartDeferrals;
    }
    return 0;
  }

  getRestartDeferrals(sessionKey: string): number {
    return this.states.get(sessionKey)?.groupDelay?.restartDeferrals ?? 0;
  }

  // ─── Telegram Stream ────────────────────────────────────────────────────────

  /**
   * Create a streaming placeholder state.
   */
  startStream(sessionKey: string, chatId: number, initialDelta: string): TelegramStreamComponent {
    const state = this.get(sessionKey);
    state.telegramStream = {
      chatId,
      messageId: 0,
      accumulated: initialDelta,
      timer: null,
    };
    return state.telegramStream;
  }

  /**
   * Get the active stream state, if any.
   */
  getStream(sessionKey: string): TelegramStreamComponent | undefined {
    return this.states.get(sessionKey)?.telegramStream;
  }

  /**
   * Clear the stream state.
   */
  clearStream(sessionKey: string): void {
    const state = this.states.get(sessionKey);
    if (state?.telegramStream) {
      if (state.telegramStream.timer !== null) {
        clearTimeout(state.telegramStream.timer);
      }
      state.telegramStream = undefined;
    }
  }

  // ─── Telegram Tool Progress ─────────────────────────────────────────────────

  /**
   * Create or get tool progress state.
   */
  getOrCreateToolProgress(
    sessionKey: string,
    chatId: number,
  ): TelegramToolProgressComponent {
    const state = this.get(sessionKey);
    if (!state.telegramToolProgress) {
      state.telegramToolProgress = {
        chatId,
        messageIds: [],
        currentMessageChars: 0,
        segments: [],
        timer: null,
        // Compat shims
        messageId: 0,
        tools: [],
      };
    }
    return state.telegramToolProgress;
  }

  getToolProgress(sessionKey: string): TelegramToolProgressComponent | undefined {
    return this.states.get(sessionKey)?.telegramToolProgress;
  }

  clearToolProgress(sessionKey: string): void {
    const state = this.states.get(sessionKey);
    if (state?.telegramToolProgress) {
      if (state.telegramToolProgress.timer !== null) {
        clearTimeout(state.telegramToolProgress.timer);
      }
      state.telegramToolProgress = undefined;
    }
  }

  hasToolProgress(sessionKey: string): boolean {
    return this.states.get(sessionKey)?.telegramToolProgress !== undefined;
  }

  // ─── Telegram Typing ────────────────────────────────────────────────────────

  /**
   * Start a typing indicator. Stores the interval timer.
   */
  startTyping(sessionKey: string, chatId: number, timer: ReturnType<typeof setInterval>): void {
    const state = this.get(sessionKey);
    // Clear existing typing for this session
    if (state.telegramTyping) {
      clearInterval(state.telegramTyping.timer);
    }
    state.telegramTyping = { chatId, timer };
  }

  isTyping(sessionKey: string): boolean {
    const state = this.states.get(sessionKey);
    return state?.telegramTyping !== undefined;
  }

  stopTyping(sessionKey: string): void {
    const state = this.states.get(sessionKey);
    if (state?.telegramTyping) {
      clearInterval(state.telegramTyping.timer);
      state.telegramTyping = undefined;
    }
  }

  // ─── Passive Message Buffer ──────────────────────────────────────────────────

  /**
   * Buffer a passive message for later insertion into the session.
   * Used when a passive message arrives during an active tool sequence to
   * prevent tool_use/tool_result pair interleaving.
   */
  bufferPassiveMessage(
    sessionKey: string,
    message: { role: 'user'; content: string | import('../providers/types.js').ContentPart[] },
  ): void {
    const state = this.get(sessionKey);
    if (!state.passiveBuffer) {
      state.passiveBuffer = { messages: [] };
    }
    state.passiveBuffer.messages.push(message);
  }

  /**
   * Drain all buffered passive messages for a session. Returns them in order.
   * Clears the buffer.
   */
  drainPassiveBuffer(
    sessionKey: string,
  ): Array<{ role: 'user'; content: string | import('../providers/types.js').ContentPart[] }> {
    const state = this.states.get(sessionKey);
    if (!state?.passiveBuffer || state.passiveBuffer.messages.length === 0) return [];
    const messages = state.passiveBuffer.messages;
    state.passiveBuffer = undefined;
    return messages;
  }

  /**
   * Check if there are buffered passive messages.
   */
  hasBufferedPassive(sessionKey: string): boolean {
    const state = this.states.get(sessionKey);
    return (state?.passiveBuffer?.messages.length ?? 0) > 0;
  }

  // ─── Chat ID ────────────────────────────────────────────────────────────────

  /**
   * Set the chat ID for a session (Telegram-specific).
   */
  setChatId(sessionKey: string, chatId: number): void {
    this.get(sessionKey).chatId = chatId;
  }

  /**
   * Get the chat ID for a session.
   */
  getChatId(sessionKey: string): number | undefined {
    return this.states.get(sessionKey)?.chatId;
  }

  // ─── DM Burst Accumulation ───────────────────────────────────────────────────

  /**
   * Set a DM burst accumulation timer. When the timer fires, the callback
   * starts inference with all messages that arrived during the window.
   *
   * If a timer is already running for this session, it is reset (debounce
   * behavior: each new message extends the window).
   *
   * Returns the delay in ms.
   */
  setDmBurst(
    sessionKey: string,
    callback: () => void,
    delayMs: number,
  ): number {
    const state = this.get(sessionKey);

    // Clear existing timer (debounce reset)
    if (state.dmBurst) {
      clearTimeout(state.dmBurst.timer);
    }

    state.dmBurst = {
      timer: setTimeout(() => {
        const s = this.states.get(sessionKey);
        if (s) s.dmBurst = undefined;
        callback();
      }, delayMs),
    };

    return delayMs;
  }

  /**
   * Check if a DM burst accumulation timer is active for this session.
   */
  hasDmBurst(sessionKey: string): boolean {
    return this.states.get(sessionKey)?.dmBurst !== undefined;
  }

  /**
   * Clear the DM burst timer without firing the callback.
   */
  clearDmBurst(sessionKey: string): void {
    const state = this.states.get(sessionKey);
    if (state?.dmBurst) {
      clearTimeout(state.dmBurst.timer);
      state.dmBurst = undefined;
    }
  }

  // ─── Cleanup ────────────────────────────────────────────────────────────────

  /**
   * Clean up ALL runtime state for a session.
   * Called on error recovery or session disposal.
   */
  cleanup(sessionKey: string): void {
    const state = this.states.get(sessionKey);
    if (!state) return;

    // Cancel inference
    if (state.inference) {
      state.inference.cancellationToken.cancelled = true;
      state.inference.abortController?.abort();
    }

    // Clear timers
    if (state.groupDelay) {
      clearTimeout(state.groupDelay.timer);
    }
    if (state.telegramStream?.timer) {
      clearTimeout(state.telegramStream.timer);
    }
    if (state.telegramToolProgress?.timer) {
      clearTimeout(state.telegramToolProgress.timer);
    }
    if (state.telegramTyping) {
      clearInterval(state.telegramTyping.timer);
    }
    if (state.dmBurst) {
      clearTimeout(state.dmBurst.timer);
    }

    this.states.delete(sessionKey);
  }

  /**
   * List all active session keys (for debugging).
   */
  keys(): string[] {
    return Array.from(this.states.keys());
  }

  /**
   * Debug dump of all session states.
   */
  dump(): Record<string, Partial<SessionState>> {
    const result: Record<string, Partial<SessionState>> = {};
    for (const [key, state] of this.states) {
      result[key] = {
        isGroup: state.isGroup,
        chatId: state.chatId,
        inference: state.inference ? {
          active: state.inference.active,
          cancellationToken: state.inference.cancellationToken,
        } : undefined,
        queue: state.queue ? { events: state.queue.events } : undefined,
      };
    }
    return result;
  }
}
