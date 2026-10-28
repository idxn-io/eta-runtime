/**
 * src/runtime/agent-runtime.ts
 *
 * AgentRuntime — the nervous system that wires everything together.
 *
 * Responsibilities:
 * - Subscribe to MessageReceivedEvent on the event bus
 * - Resolve/create the session for the incoming message
 * - Inject the system prompt on first message in a new session
 * - Add the user message to session history
 * - Submit inference operations to the OperationExecutor
 * - Handle per-session concurrency (in-flight guards, queuing)
 * - Handle group chat delays, passive messages, and restart logic
 * - Emit MessageSendEvent with the final response
 * - Isolate errors — handler failures emit ErrorEvent and return, never crash
 *
 * Phase 4 migration: inference runs through OperationExecutor instead of
 * direct InferenceLoop instantiation. The executor owns: tiered system prompts,
 * overhead measurement, compaction, repair, context ceiling, and the inference
 * loop. The runtime owns: message flow, concurrency, group chat logic,
 * voice transcription, cancellation, rollback.
 *
 * Session key format: "main:<channel>:<userId>"
 * e.g. "main:telegram:123456789"
 */

import type { EventBus } from '../core/event-bus.js';
import { MessageReceivedEvent, MessageSendEvent, ErrorEvent, InferenceCancelledEvent } from '../core/event-types.js';
import type { ContentPart } from '../core/event-types.js';
import { parseSessionKey } from '../core/session-key.js';
import { repairHistory } from '../sessions/repair.js';
import { ContextOverflowError } from '../providers/index.js';
import type { SessionManager } from '../sessions/index.js';
import { SessionStateStore } from '../sessions/session-state.js';
import type { SessionOverrideManager } from '../sessions/session-overrides.js';
import type { OperationExecutor } from '../operations/index.js';
import { OperationPriority } from '../operations/index.js';
import { IterationLimitError, EmptyResponseError } from '../tools/index.js';
import type { AgentConfig } from './types.js';
import type { ContextBuilder } from './context-builder.js';
/** Duck-typed transcriber — works with VoiceTranscriber or WhisperServiceClient */
interface Transcriber {
  transcribe(audio: Buffer): Promise<string>;
}

import type { CommandRouter } from './command-router.js';
import { timestampMessage } from './timestamp.js';

const SOURCE = 'agent-runtime';

// ─── AgentRuntime ─────────────────────────────────────────────────────────────

export class AgentRuntime {
  /** Optional command router — handles slash commands before inference */
  private commandRouter: CommandRouter | null = null;

  /** Session override manager — per-session config overrides with lease decay */
  private overrideManager: SessionOverrideManager | null = null;

  /**
   * ECS-style session state store — all per-session runtime state lives here.
   * Replaces the previous scattered Maps/Sets (inFlight, messageQueue,
   * cancellationTokens, abortControllers, groupDelayTimers, waitingForSubstance).
   */
  readonly sessionState: SessionStateStore;

  constructor(
    private readonly config: AgentConfig,
    private readonly bus: EventBus,
    private readonly sessionManager: SessionManager,
    private readonly executor: OperationExecutor,
    private readonly contextBuilder: ContextBuilder,
    private readonly voiceTranscriber?: Transcriber,
    sessionState?: SessionStateStore,
  ) {
    // Use provided store or create one with group session keys from config
    const groupKeys = config.chatRelay?.map(r => r.sessionKey) ?? [];
    this.sessionState = sessionState ?? new SessionStateStore(groupKeys);
  }

  /**
   * Set the session override manager.
   * Called during boot after SessionOverrideManager is created.
   */
  setOverrideManager(manager: SessionOverrideManager): void {
    this.overrideManager = manager;
  }

  // ─── Command Router ─────────────────────────────────────────────────────────

  /**
   * Set the command router for slash command handling.
   * Called during boot after CommandRouter is constructed.
   */
  setCommandRouter(router: CommandRouter): void {
    this.commandRouter = router;
  }

  /**
   * Cancel in-flight inference for a session.
   * Sets the cancellation flag, clears in-flight and queue state,
   * repairs orphaned tool_use blocks in the session, and emits
   * InferenceCancelledEvent so channel plugins can clear edit targets.
   * Returns true if there was something to cancel.
   */
  cancelInference(sessionKey: string): boolean {
    const cancelled = this.sessionState.cancelInference(sessionKey);
    if (!cancelled) return false;

    // Clear queue and clean up all state
    this.sessionState.drainQueue(sessionKey);

    // Repair orphaned tool_use blocks left by the cancelled inference.
    this.repairSession(sessionKey);

    // Emit cancellation event so channel plugins can clear streaming/progress state.
    const parsed = parseSessionKey(sessionKey);
    this.bus.emitSync(
      new InferenceCancelledEvent(parsed.channel ?? '', parsed.target ?? '', SOURCE, sessionKey),
    );

    return true;
  }

  /**
   * Run repairHistory() on an in-memory session to fix orphaned tool_use blocks.
   *
   * Called in three contexts:
   * - After /stop cancellation (tool_use without result from interrupted inference)
   * - Before every inference turn (catches orphans from prior errors/crashes)
   * - On cold load from disk (handled by SessionManager.getOrCreate)
   *
   * The pre-inference call is the critical one: without it, a user message arriving
   * after a failed tool call creates assistant(toolCalls) → user(new msg) which
   * Anthropic rejects with 400. The repair inserts synthetic tool_result between them.
   */
  private repairSession(sessionKey: string): void {
    const history = this.sessionManager.getHistory(sessionKey);
    if (history.length === 0) return;

    const { messages: repaired, repaired: didRepair } = repairHistory(history);
    if (didRepair) {
      console.warn(
        `[${SOURCE}] repaired orphaned tool_use in session ${sessionKey} — ` +
        `${history.length} msgs → ${repaired.length} msgs`,
      );
      // getHistory returns a copy, so we need to update via the session manager.
      // The cleanest way is to call replaceHistory if available, or archive+recreate.
      // Since SessionManager doesn't expose replaceHistory, we directly mutate
      // the session object from the cache via getOrCreate (which returns the cached ref).
      const session = this.sessionManager.getOrCreate(sessionKey, this.config.id);
      session.messages = repaired;
      session.metadata.messageCount = repaired.length;
      // Persist repair to disk so it survives crashes between repair and next addMessage
      try {
        this.sessionManager.saveSession(sessionKey);
      } catch (err) {
        console.error(`[agent-runtime] failed to persist repair for ${sessionKey}:`, err);
      }
    }
  }

  // ─── Subscription ───────────────────────────────────────────────────────────

  /**
   * Subscribe to MessageReceivedEvent on the bus.
   * Called once during boot — the runtime listens for the lifetime of the process.
   */
  subscribe(): void {
    this.bus.subscribe(MessageReceivedEvent, (event) => {
      // Fire-and-forget; errors handled inside handleMessage
      void this.handleMessage(event);
    });

    // ── Record message-tool sends in target session ──────────────────────
    // When a cron job or sub-agent uses the message tool to send to a chat,
    // the sent message never enters the target chat's main session history.
    // This means the main session loses context of what was said — and when
    // someone replies, the agent has no idea what they're replying to.
    //
    // Fix: intercept MessageSendEvents from the message-tool and record them
    // as assistant messages in the target chat's main session.
    this.bus.subscribe(MessageSendEvent, (event) => {
      if (event.source !== 'message-tool') return;

      // Build the main session key for the target chat
      const targetSessionKey = `main:${event.channel}:${event.userId}`;

      // Only inject if this session already exists on disk (don't create
      // brand-new sessions just because a cron job sent a message).
      // Use getOrCreate to ensure the session is loaded into the in-memory
      // cache — sessionExists checks disk but addMessage requires cache.
      if (!this.sessionExists(targetSessionKey)) return;
      this.sessionManager.getOrCreate(targetSessionKey, 'agent');

      // Don't double-record: if the message tool was called from within the
      // target session's own inference, the tool call is already in history
      // (as a tool_use/tool_result pair). Only inject for cross-session sends
      // (cron jobs, sub-agents, etc.).
      // Note: event.sessionKey is set by the message tool to the caller's session.
      const callerKey = event.sessionKey;
      const callerMainKey = callerKey
        ? (callerKey.startsWith('main:') ? callerKey : `main:${callerKey}`)
        : null;
      if (callerMainKey === targetSessionKey) return;

      // Record as an assistant message so the session has full context
      try {
        this.sessionManager.addMessage(targetSessionKey, {
          role: 'assistant',
          content: event.content,
        });
        console.log(
          `[${SOURCE}] recorded message-tool send in ${targetSessionKey} (from ${callerMainKey ?? 'unknown session'})`,
        );
      } catch (err) {
        // Non-fatal — session may have been cleaned up between the check and the write
        console.error(`[${SOURCE}] failed to record message-tool send in ${targetSessionKey}:`, err);
      }
    });
  }

  // ─── Main Handler ───────────────────────────────────────────────────────────

  /**
   * Handle an inbound message from any channel.
   *
   * Flow:
   *   1. Resolve session key from channel + userId
   *   2. Per-session concurrency guard (drop if already in-flight)
   *   3. getOrCreate session
   *   4. If new session: build and inject system prompt
   *   5. Add user message to session history
   *   6. Submit inference operation to executor
   *   7. Emit MessageSendEvent with response
   */
  async handleMessage(event: MessageReceivedEvent): Promise<void> {
    // Use event's sessionKey if provided (group chats set chat-scoped keys),
    // otherwise derive from channel + userId (DMs)
    const sessionKey = event.sessionKey
      ? (event.sessionKey.startsWith('main:') ? event.sessionKey : `main:${event.sessionKey}`)
      : this.resolveSessionKey(event.channel, event.userId);

    // ── Touch activity for until-idle leases ──────────────────────────────────
    this.overrideManager?.touchActivity(sessionKey);

    // ── Slash command fast path — bypasses in-flight guard entirely ──────────
    if (this.commandRouter) {
      const handled = await this.commandRouter.handle(event, sessionKey);
      if (handled) return;
    }

    // ── Passive messages: context only, no inference ──────────────────────────
    // Bot messages in group chats are added to session history so the model
    // can see what was said, but don't trigger an inference turn.
    // EXCEPTION: In group chats, a passive bot message during active inference
    // should abort-and-restart so our response accounts for what the other bot said.
    if (event.passive) {
      const state = this.sessionState.get(sessionKey);

      // Always append to session so context is available
      await this.appendPassiveMessage(event, sessionKey);

      // In group chats: if inference is in-flight, trigger abort-and-restart
      if (state.isGroup && state.inference?.active) {
        const messageText = typeof event.content === 'string' ? event.content : '';
        const isTypingIndicator = messageText.trim() === '...' || messageText.trim() === '…';

        if (isTypingIndicator) {
          // Typing indicator from peer bot — just note it, don't abort.
          // The peer is composing; we'll see their message when it arrives.
          console.log(`[${SOURCE}] typing indicator from bot in ${sessionKey} — noted (not aborting)`);
        } else if (this.sessionState.isWaitingForSubstance(sessionKey)) {
          console.log(`[${SOURCE}] substance arrived in ${sessionKey} after typing indicator — restarting inference`);
          this.sessionState.setWaitingForSubstance(sessionKey, false);
          this.triggerGroupRestart(sessionKey, event);
        } else {
          // Passive bot message during inference — don't abort. The message
          // is already appended to session history. Current inference continues;
          // the model will see this message on the next turn. Aborting here
          // causes infinite restart loops when two bots are active in the
          // same group chat.
          console.log(`[${SOURCE}] bot message during inference in ${sessionKey} — appended (not aborting)`);
        }
      }

      return;
    }

    // ── Group chat delay — wait for message burst to settle ──────────────────
    if (this.sessionState.isGroup(sessionKey)) {
      // If inference is in-flight, DON'T abort — let it finish.
      // The new message is appended to session history and will be visible
      // on the next inference turn. Aborting in-flight inference in a
      // multi-bot group chat causes infinite restart loops: message arrives →
      // abort → restart → another message arrives → abort → restart → ...
      // The model's current response may be slightly stale, but that's better
      // than never responding at all.
      if (this.sessionState.isInFlight(sessionKey)) {
        console.log(`[${SOURCE}] new message during in-flight inference in group ${sessionKey} — appending, not aborting`);
        this.sessionState.enqueue(sessionKey, event);
        return;
      }

      // Not in-flight — apply delay before starting inference.
      // baseDelayMs from config controls turn-taking priority in multi-bot chats:
      // lower value = responds first to untagged messages.
      this.sessionState.enqueue(sessionKey, event);
      const baseDelayMs = this.config.groupChat?.baseDelayMs ?? 2000;
      const jitterMs = this.config.groupChat?.jitterMs ?? 1000;
      const delay = baseDelayMs + Math.random() * jitterMs;

      const delayMs = this.sessionState.setGroupDelay(sessionKey, () => {
        if (this.sessionState.isWaitingForSubstance(sessionKey)) {
          console.log(`[${SOURCE}] group delay expired but waiting for substance in ${sessionKey}`);
          return;
        }
        void this.startGroupInference(sessionKey);
      }, delay);
      console.log(`[${SOURCE}] group delay ${delayMs}ms for ${sessionKey}`);
      return;
    }

    // ── DM: standard concurrency guard with queuing ──────────────────────────
    if (this.sessionState.isInFlight(sessionKey)) {
      const msgPreview = typeof event.content === 'string' ? event.content.slice(0, 80) : '[non-text]';
      const depth = this.sessionState.enqueue(sessionKey, event);
      console.log(
        `[${SOURCE}] queued message — inference in-flight for ${sessionKey} (queue depth: ${depth}) msg="${msgPreview}"`,
      );
      return;
    }

    // ── DM burst accumulation ────────────────────────────────────────────────
    // When Telegram splits a long paste into multiple messages, they arrive in
    // rapid succession. Without debouncing, the first message fires inference
    // immediately and the rest queue as separate turns (N messages = N inferences).
    // Instead, we wait a short window for the burst to settle, then process all
    // accumulated messages together in one inference turn.
    const dmBurstWindowMs = this.config.dmBurst?.windowMs ?? 1500;
    if (dmBurstWindowMs > 0) {
      this.sessionState.enqueue(sessionKey, event);

      if (this.sessionState.hasDmBurst(sessionKey)) {
        // Timer already running — reset it (message extends the window)
        this.sessionState.setDmBurst(sessionKey, () => {
          void this.startDmInference(sessionKey);
        }, dmBurstWindowMs);
        console.log(`[${SOURCE}] DM burst extended for ${sessionKey} (${dmBurstWindowMs}ms)`);
        return;
      }

      // First message in burst — start the accumulation timer
      this.sessionState.setDmBurst(sessionKey, () => {
        void this.startDmInference(sessionKey);
      }, dmBurstWindowMs);
      console.log(`[${SOURCE}] DM burst started for ${sessionKey} (${dmBurstWindowMs}ms)`);
      return;
    }

    // ── DM burst disabled (windowMs=0) — legacy immediate inference ──────────
    // Mark inference as starting
    const inferenceState = this.sessionState.startInference(sessionKey);

    try {
      await this.processMessage(event, sessionKey);

      // Process any queued messages that arrived during inference
      let nextEvent: MessageReceivedEvent | undefined;
      while ((nextEvent = this.sessionState.dequeue(sessionKey)) !== undefined) {
        console.log(`[${SOURCE}] processing queued message for ${sessionKey}`);
        await this.processMessage(nextEvent, sessionKey);
      }
    } catch (err) {
      const error = err instanceof Error ? err : new Error(String(err));

      if (err instanceof ContextOverflowError) {
        console.error(
          `[${SOURCE}] context overflow in ${sessionKey} — rolling back to recover`,
        );

        const history = this.sessionManager.getHistory(sessionKey);
        let rollbackCount = 0;
        for (let i = history.length - 1; i >= 0; i--) {
          const msg = history[i];
          rollbackCount++;
          if (msg.role === 'user') break;
        }

        if (rollbackCount > 0) {
          const removed = this.sessionManager.popMessages(sessionKey, rollbackCount);
          console.warn(
            `[${SOURCE}] rolled back ${removed.length} messages from ${sessionKey}`,
          );
        }

        this.repairSession(sessionKey);
        this.bus.emitSync(new ErrorEvent(SOURCE, error, 'error', SOURCE, sessionKey));
        this.bus.emitSync(
          new MessageSendEvent(
            event.channel, event.userId,
            `⚠️ Context overflow — rolled back last turn. Please re-send your message.`,
            undefined, undefined, SOURCE, sessionKey,
          ),
        );
      } else {
        console.error(`[${SOURCE}] unhandled error in session ${sessionKey}:`, error);
        this.bus.emitSync(new ErrorEvent(SOURCE, error, 'error', SOURCE, sessionKey));
        this.bus.emitSync(
          new MessageSendEvent(
            event.channel, event.userId,
            `⚠️ Error: ${error.message.slice(0, 200)}`,
            undefined, undefined, SOURCE, sessionKey,
          ),
        );
      }
    } finally {
      // Flush any passive messages that were buffered during tool sequences.
      // These must be appended AFTER the tool_use/tool_result pairs are complete,
      // not interleaved between them.
      this.flushPassiveBuffer(sessionKey);

      // Decrement lease on session overrides (turn-based decay)
      this.overrideManager?.decrementLease(sessionKey);

      this.sessionState.endInference(sessionKey);
      this.sessionState.drainQueue(sessionKey);
    }
  }

  // ─── Session Key ───────────────────────────────────────────────────────────

  /**
   * Build a canonical session key from channel + userId.
   * Format: "main:<channel>:<userId>"
   */
  resolveSessionKey(channel: string, userId: string): string {
    return `main:${channel}:${userId}`;
  }

  // ─── DM Burst Inference ─────────────────────────────────────────────────────

  /**
   * Start DM inference after the burst accumulation window expires.
   *
   * Drains all queued messages into session history as a single combined user
   * message, then runs one inference turn. Messages that arrive DURING
   * inference are queued normally and processed as follow-up turns.
   */
  private async startDmInference(sessionKey: string): Promise<void> {
    // Guard: if inference somehow started between timer set and fire, re-queue
    if (this.sessionState.isInFlight(sessionKey)) {
      console.log(`[${SOURCE}] DM burst fired but inference already in-flight for ${sessionKey}`);
      return;
    }

    // Drain all accumulated messages from the burst window
    const burstEvents = this.sessionState.drainQueue(sessionKey);
    if (burstEvents.length === 0) {
      console.log(`[${SOURCE}] DM burst fired but queue empty for ${sessionKey}`);
      return;
    }

    console.log(
      `[${SOURCE}] DM burst processing ${burstEvents.length} accumulated message(s) for ${sessionKey}`,
    );

    // Use the first event as the "primary" for channel/userId metadata.
    // If multiple messages arrived, merge them into a single processMessage call
    // by combining content. This keeps it as one user turn in the session.
    const primaryEvent = burstEvents[0]!;

    // Mark inference as starting
    this.sessionState.startInference(sessionKey);

    try {
      if (burstEvents.length === 1) {
        // Single message — process normally
        await this.processMessage(primaryEvent, sessionKey);
      } else {
        // Multiple messages — process first, then queue the rest as follow-ups.
        // Each gets its own processMessage call so media attachments, voice notes,
        // etc. are handled correctly (can't just concatenate text).
        await this.processMessage(primaryEvent, sessionKey);
        for (let i = 1; i < burstEvents.length; i++) {
          console.log(`[${SOURCE}] processing burst message ${i + 1}/${burstEvents.length} for ${sessionKey}`);
          await this.processMessage(burstEvents[i]!, sessionKey);
        }
      }

      // Process any messages that arrived DURING inference (normal queue drain)
      let nextEvent: MessageReceivedEvent | undefined;
      while ((nextEvent = this.sessionState.dequeue(sessionKey)) !== undefined) {
        console.log(`[${SOURCE}] processing queued message for ${sessionKey}`);
        await this.processMessage(nextEvent, sessionKey);
      }
    } catch (err) {
      const error = err instanceof Error ? err : new Error(String(err));
      console.error(`[${SOURCE}] error in DM burst inference for ${sessionKey}:`, error);
      this.bus.emitSync(new ErrorEvent(SOURCE, error, 'error', SOURCE, sessionKey));
      this.bus.emitSync(
        new MessageSendEvent(
          primaryEvent.channel, primaryEvent.userId,
          `⚠️ Error: ${error.message.slice(0, 200)}`,
          undefined, undefined, SOURCE, sessionKey,
        ),
      );
    } finally {
      this.flushPassiveBuffer(sessionKey);
      this.overrideManager?.decrementLease(sessionKey);
      this.sessionState.endInference(sessionKey);
      this.sessionState.drainQueue(sessionKey);
    }
  }

  // ─── Group Chat Helpers ────────────────────────────────────────────────────

  /**
   * Trigger a group chat inference restart after abort.
   * Waits briefly for the aborted inference to clean up, then starts a new
   * inference turn. The triggering message is already in session history
   * (appended as passive), so we go directly to processGroupInference.
   */
  private triggerGroupRestart(sessionKey: string, triggerEvent: MessageReceivedEvent): void {
    const deferrals = this.sessionState.incrementRestartDeferrals(sessionKey);
    const maxDeferrals = this.config.groupChat?.maxDeferrals ?? 3;
    const baseDelayMs = this.config.groupChat?.baseDelayMs ?? 1000;

    // After enough deferrals, stop waiting — join the conversation even if
    // messages are still flowing. Patience but not infinite patience.
    if (deferrals > maxDeferrals) {
      console.log(`[${SOURCE}] max deferrals (${maxDeferrals}) reached for ${sessionKey} — restarting now`);
      void this.restartGroupInference(sessionKey, triggerEvent);
      return;
    }

    // Expanding delay: grows by baseDelayMs per deferral + jitter
    const delayMs = baseDelayMs + deferrals * baseDelayMs + Math.random() * 1000;
    console.log(`[${SOURCE}] scheduling group restart for ${sessionKey} (deferral ${deferrals}/${maxDeferrals}, ${Math.round(delayMs)}ms)`);

    this.sessionState.setGroupDelay(sessionKey, () => {
      if (this.sessionState.isWaitingForSubstance(sessionKey)) {
        console.log(`[${SOURCE}] group restart deferred — waiting for substance in ${sessionKey}`);
        return;
      }
      void this.restartGroupInference(sessionKey, triggerEvent);
    }, delayMs);
  }

  /**
   * Restart inference for a group session after an abort.
   * Unlike startGroupInference, this does NOT drain queued messages into session
   * (the triggering content is already in history from the passive append).
   * Any messages that queued during the delay ARE drained and added.
   */
  private async restartGroupInference(
    sessionKey: string,
    triggerEvent: MessageReceivedEvent,
  ): Promise<void> {
    if (this.sessionState.isInFlight(sessionKey)) {
      console.log(`[${SOURCE}] group restart blocked — already in-flight for ${sessionKey}`);
      return;
    }

    // Drain any messages that queued during the delay period and add them
    const queue = this.sessionState.drainQueue(sessionKey);
    const inference = this.sessionState.startInferenceWithAbort(sessionKey);

    try {
      for (const queuedEvent of queue) {
        const content = await this.buildUserContent(queuedEvent);
        this.sessionManager.getOrCreate(sessionKey, this.config.id);
        this.sessionManager.addMessage(sessionKey, { role: 'user', content });
      }

      await this.processGroupInference(triggerEvent, sessionKey, inference);

      // Process any messages that queued during inference
      let nextEvent: MessageReceivedEvent | undefined;
      while ((nextEvent = this.sessionState.dequeue(sessionKey)) !== undefined) {
        await this.processMessage(nextEvent, sessionKey);
      }
    } catch (err) {
      const error = err instanceof Error ? err : new Error(String(err));
      console.error(`[${SOURCE}] error in group restart inference for ${sessionKey}:`, error);
      this.bus.emitSync(new ErrorEvent(SOURCE, error, 'error', SOURCE, sessionKey));
    } finally {
      this.flushPassiveBuffer(sessionKey);
      this.sessionState.endInference(sessionKey);
      this.sessionState.setWaitingForSubstance(sessionKey, false);
    }
  }

  /**
   * Start inference for a group session after the delay has expired.
   * Drains queued messages into the session, then runs processGroupInference.
   */
  private async startGroupInference(sessionKey: string): Promise<void> {
    const queue = this.sessionState.drainQueue(sessionKey);
    if (queue.length === 0) return;

    const triggerEvent = queue[queue.length - 1];
    if (!triggerEvent) return;

    if (this.sessionState.isInFlight(sessionKey)) {
      console.log(`[${SOURCE}] group inference start blocked — already in-flight for ${sessionKey}`);
      return;
    }

    const inference = this.sessionState.startInferenceWithAbort(sessionKey);

    try {
      // Add all queued messages to session before inference
      for (const queuedEvent of queue) {
        const content = await this.buildUserContent(queuedEvent);
        this.sessionManager.getOrCreate(sessionKey, this.config.id);
        this.sessionManager.addMessage(sessionKey, { role: 'user', content });
      }

      await this.processGroupInference(triggerEvent, sessionKey, inference);

      // Process any messages that queued during inference
      let nextEvent: MessageReceivedEvent | undefined;
      while ((nextEvent = this.sessionState.dequeue(sessionKey)) !== undefined) {
        await this.processMessage(nextEvent, sessionKey);
      }
    } catch (err) {
      const error = err instanceof Error ? err : new Error(String(err));
      console.error(`[${SOURCE}] error in group inference for ${sessionKey}:`, error);
      this.bus.emitSync(new ErrorEvent(SOURCE, error, 'error', SOURCE, sessionKey));
    } finally {
      this.flushPassiveBuffer(sessionKey);
      this.sessionState.endInference(sessionKey);
      this.sessionState.setWaitingForSubstance(sessionKey, false);
    }
  }

  /**
   * Run inference for a group session where messages are already in the session.
   * Messages were added by startGroupInference/restartGroupInference.
   * Submits to executor with no message (messages already in session).
   */
  private async processGroupInference(
    event: MessageReceivedEvent,
    sessionKey: string,
    inference: import('../sessions/session-state.js').InferenceComponent,
  ): Promise<void> {
    const { channel, userId } = event;

    const isNewSession = !this.sessionExists(sessionKey);
    const session = this.sessionManager.getOrCreate(sessionKey, this.config.id);

    if (isNewSession || session.messages.length === 0) {
      const systemPrompt = await this.contextBuilder.buildSystemPrompt(
        sessionKey, channel, this.sessionManager,
      );
      this.sessionManager.addMessage(sessionKey, { role: 'system', content: systemPrompt });
    }

    try {
      // Submit to executor — no message (already in session), streaming enabled.
      // The executor handles: tiered prompts, overhead, repair, compaction,
      // context ceiling, and the inference loop.
      const result = await this.executor.submit({
        source: 'channel',
        label: `group:${channel}:${userId}`,
        session: { mode: 'existing', key: sessionKey },
        // No message — messages already added to session by the group drain
        priority: OperationPriority.GROUP_RESTART,
        delivery: { mode: 'return' },
        streaming: true,
        cleanup: { mode: 'keep' },
        isCancelled: () => inference.cancellationToken.cancelled,
        abortSignal: inference.abortController?.signal,
        checkPendingMessages: () => this.sessionState.hasQueuedMessages(sessionKey),
      });

      const response = result.response;

      if (inference.cancellationToken.cancelled) {
        console.log(`[${SOURCE}] group inference aborted for ${sessionKey} — cleaning up`);
        this.rollbackPartialResponse(sessionKey);
        return;
      }

      if (response === '' && !inference.cancellationToken.cancelled) {
        console.log(`[${SOURCE}] inference loop interrupted by pending message in group ${sessionKey}`);
        this.repairSession(sessionKey);
        return;
      }

      const trimmed = response.trim();
      const isSilent = trimmed === 'SILENT' || trimmed === 'HEARTBEAT_OK';

      if (!inference.cancellationToken.cancelled && !isSilent) {
        this.bus.emitSync(
          new MessageSendEvent(channel, userId, response, undefined, undefined, SOURCE, sessionKey),
        );
      } else if (isSilent) {
        console.log(`[${SOURCE}] model chose silence for ${sessionKey} — no response emitted`);
      }
    } catch (err) {
      if (err instanceof EmptyResponseError) {
        // Groups share context with other bots/humans. Don't auto-quarantine;
        // log it and stay quiet (/safemode in the group does it by hand).
        this.repairSession(sessionKey);
        console.warn(`[${SOURCE}] group ${sessionKey}: ${err.message} (not auto-quarantining group)`);
        return;
      }
      if (err instanceof IterationLimitError) {
        console.warn(
          `[${SOURCE}] iteration limit (${err.iterationBudget}) reached for group ${sessionKey} — sending continue prompt`,
        );
        this.repairSession(sessionKey);
        const continueMsg = err.lastContent
          ? `${err.lastContent}\n\n⚠️ _Turn limit reached — still more work to do._`
          : `⚠️ _Turn limit reached mid-task. Continue?_`;
        const sendEvent = new MessageSendEvent(
          channel, userId, continueMsg, undefined, undefined, SOURCE, sessionKey,
        );
        (sendEvent as any).buttons = [
          [
            { text: '▶️ Continue', callbackData: 'Continue where you left off.' },
            { text: '⏹️ Stop', callbackData: 'Stop, that\'s enough.' },
          ],
        ];
        this.bus.emitSync(sendEvent);
        return;
      }
      // Let the parent handle it
      throw err;
    }
  }

  /**
   * Roll back a partial assistant response from an aborted inference.
   * Removes messages from the end until we hit the last user message.
   */
  private rollbackPartialResponse(sessionKey: string): void {
    const history = this.sessionManager.getHistory(sessionKey);
    let rollbackCount = 0;
    for (let i = history.length - 1; i >= 0; i--) {
      const msg = history[i];
      if (msg.role === 'user') break; // Stop before the user message
      rollbackCount++;
    }
    if (rollbackCount > 0) {
      this.sessionManager.popMessages(sessionKey, rollbackCount);
      console.log(`[${SOURCE}] rolled back ${rollbackCount} partial messages from ${sessionKey}`);
    }
    this.repairSession(sessionKey);
  }

  // ─── Internal ──────────────────────────────────────────────────────────────

  private async processMessage(
    event: MessageReceivedEvent,
    sessionKey: string,
  ): Promise<void> {
    const { channel, userId } = event;

    // ── 1. Get or create session ───────────────────────────────────────────
    const isNewSession = !this.sessionExists(sessionKey);
    const session = this.sessionManager.getOrCreate(sessionKey, this.config.id);

    // ── 2. Inject system prompt on first message ───────────────────────────
    if (isNewSession || session.messages.length === 0) {
      const systemPrompt = await this.contextBuilder.buildSystemPrompt(
        sessionKey,
        channel,
        this.sessionManager,
      );

      this.sessionManager.addMessage(sessionKey, {
        role: 'system',
        content: systemPrompt,
      });
    }

    // ── 3. Add user message ──────────────────────────────────────────────
    // buildUserContent returns string for text-only, ContentPart[] for images, async for voice
    // Build now (voice transcription etc. can run while queued), but append
    // only when our op actually starts. Appending before submit() made the
    // message visible to an op already running in this session (e.g. a
    // sub-agent announce), which could answer it — leaving this op with an
    // assistant-terminated history and a 400 "prefill" error.
    const userContent = await this.buildUserContent(event);
    const appendUserMessage = () => {
      this.sessionManager.addMessage(sessionKey, {
        role: 'user',
        content: userContent,
      });
    };

    // ── 4. Get the inference component from session state ──────────────────
    const inference = this.sessionState.get(sessionKey).inference;
    const cancellationToken = inference?.cancellationToken ?? { cancelled: false };

    try {
      // ── 5. Submit to executor ──────────────────────────────────────────
      // The user message is appended via prepareMessages when the op starts.
      // The executor handles: tiered system prompts, overhead measurement,
      // compaction, repair, context ceiling, and the inference loop.
      const result = await this.executor.submit({
        source: 'channel',
        label: `dm:${channel}:${userId}`,
        session: { mode: 'existing', key: sessionKey },
        // No message field — appended by prepareMessages when the op starts
        prepareMessages: appendUserMessage,
        priority: OperationPriority.INTERACTIVE,
        delivery: { mode: 'return' },
        streaming: true,
        cleanup: { mode: 'keep' },
        isCancelled: () => cancellationToken.cancelled,
        checkPendingMessages: () => this.sessionState.hasQueuedMessages(sessionKey),
      });

      const response = result.response;

      // ── 6. Handle interrupted tool chain ─────────────────────────────────
      if (response === '' && !cancellationToken.cancelled) {
        // Only reachable via a real early exit now; empty model replies throw
        // EmptyResponseError (handled below) instead of returning ''.
        console.log(`[${SOURCE}] inference loop exited early (interrupt/abort) — repairing session`);
        this.repairSession(sessionKey);
        return;
      }

      // ── 7. Emit response (skip if cancelled — /stop already sent confirmation) ──
      const trimmed = response.trim();
      const isSilent = trimmed === 'SILENT' || trimmed === 'HEARTBEAT_OK';

      if (!cancellationToken.cancelled && !isSilent) {
        this.bus.emitSync(
          new MessageSendEvent(
            channel,
            userId,
            response,
            undefined,
            undefined,
            SOURCE,
            sessionKey,
          ),
        );
      } else if (isSilent) {
        console.log(`[${SOURCE}] model chose silence for ${sessionKey} — no response emitted`);
      }
    } catch (err) {
      if (err instanceof EmptyResponseError) {
        await this.handleEmptyResponse(err, sessionKey, channel, userId, cancellationToken);
        return;
      }
      if (err instanceof IterationLimitError) {
        // Iteration limit hit mid-tool-chain — send whatever content we have
        // plus a "Continue?" button so the user can resume with one tap.
        console.warn(
          `[${SOURCE}] iteration limit (${err.iterationBudget}) reached for ${sessionKey} — sending continue prompt`,
        );

        // Repair orphaned tool_use blocks from the interrupted chain
        this.repairSession(sessionKey);

        const continueMsg = err.lastContent
          ? `${err.lastContent}\n\n⚠️ _Turn limit reached — still more work to do._`
          : `⚠️ _Turn limit reached mid-task. Continue?_`;

        const sendEvent = new MessageSendEvent(
          channel, userId, continueMsg, undefined, undefined, SOURCE, sessionKey,
        );
        // Attach inline buttons — TelegramPlugin reads these via TelegramSendExtras
        (sendEvent as any).buttons = [
          [
            { text: '▶️ Continue', callbackData: 'Continue where you left off.' },
            { text: '⏹️ Stop', callbackData: 'Stop, that\'s enough.' },
          ],
        ];
        this.bus.emitSync(sendEvent);
        return;
      }
      throw err; // Re-throw anything else
    } finally {
      // Inference cleanup handled by handleMessage's finally block
    }
  }

  // ─── Safe mode ──────────────────────────────────────────────────────────────

  /**
   * The model refused (provider classifier) or kept returning empty turns.
   *
   * Safe mode: quarantine all prior non-system messages (moved to
   * sessions/quarantine/, not deleted), keep the system prompt + the last real
   * user message, and retry ONCE. If the retry also fails, stay in safe mode
   * and tell the user. /unquarantine restores history; /safemode does this by hand.
   */
  private async handleEmptyResponse(
    err: EmptyResponseError,
    sessionKey: string,
    channel: string,
    userId: string,
    cancellationToken: { cancelled: boolean },
  ): Promise<void> {
    const send = (text: string) =>
      this.bus.emitSync(new MessageSendEvent(channel, userId, text, undefined, undefined, SOURCE, sessionKey));

    this.repairSession(sessionKey);
    const reason = err.stopReason === 'refusal' ? 'provider refusal' : 'repeated empty replies';
    console.warn(`[${SOURCE}] ${sessionKey}: ${err.message} — entering safe mode`);

    const q = this.sessionManager.quarantine(sessionKey, reason, { keepLastUser: true });
    if (!q || !q.lastUser) {
      // Nothing to quarantine: the failure happened on a near-empty context.
      send(`⚠️ ${err.message}`);
      return;
    }
    console.warn(`[${SOURCE}] ${sessionKey}: quarantined ${q.count} messages → ${q.file}; retrying`);

    try {
      const retry = await this.executor.submit({
        source: 'channel',
        label: `dm:${channel}:${userId}:safe-mode`,
        session: { mode: 'existing', key: sessionKey },
        priority: OperationPriority.INTERACTIVE,
        delivery: { mode: 'return' },
        streaming: true,
        cleanup: { mode: 'keep' },
        isCancelled: () => cancellationToken.cancelled,
        checkPendingMessages: () => this.sessionState.hasQueuedMessages(sessionKey),
      });
      if (cancellationToken.cancelled) return;
      const text = retry.response.trim();
      send(
        `🛡️ _Safe mode: ${reason} on the last reply, so I quarantined ${q.count} earlier messages and retried. ` +
        `/unquarantine brings them back._` + (text ? `\n\n${retry.response}` : ''),
      );
    } catch (retryErr) {
      this.repairSession(sessionKey);
      const msg = retryErr instanceof Error ? retryErr.message : String(retryErr);
      console.error(`[${SOURCE}] ${sessionKey}: safe-mode retry failed: ${msg}`);
      send(
        `⚠️ ${err.message}\n\nThe safe-mode retry (${q.count} messages quarantined) also failed: ${msg.slice(0, 300)}\n` +
        `The message itself is probably what's tripping it. Try rephrasing. /unquarantine restores history.`,
      );
    }
  }

  /**
   * Append a passive message to session history without triggering inference.
   * Used for bot-to-bot messages in group chats — the content is visible in
   * context for future turns but no response is generated.
   *
   * When inference is in-flight, the message is BUFFERED instead of immediately
   * appended. This prevents passive messages from interleaving with tool_use/
   * tool_result pairs — a structural invariant violation that causes Anthropic
   * 400 errors. Buffered messages are flushed by the inference loop after each
   * tool result is persisted, or by the finally block when inference ends.
   */
  private async appendPassiveMessage(
    event: MessageReceivedEvent,
    sessionKey: string,
  ): Promise<void> {
    // Ensure session exists
    this.sessionManager.getOrCreate(sessionKey, this.config.id);

    // Build content (handles voice transcription, images, etc.)
    const content = await this.buildUserContent(event);

    // Prefix with sender info so the model knows who said what
    const label = `[passive, from bot ${event.userId}]`;
    const labeledContent = typeof content === 'string'
      ? `${label} ${content}`
      : content; // ContentPart[] — can't easily prefix, leave as-is

    // If inference is in-flight, buffer the message to prevent interleaving
    // with tool_use/tool_result pairs. The inference loop or finally block
    // will flush buffered messages at a safe point.
    if (this.sessionState.isInFlight(sessionKey)) {
      this.sessionState.bufferPassiveMessage(sessionKey, {
        role: 'user',
        content: labeledContent,
      });
      console.log(
        `[${SOURCE}] passive message from ${event.userId} BUFFERED for ${sessionKey} — inference in-flight`,
      );
      return;
    }

    this.sessionManager.addMessage(sessionKey, {
      role: 'user',
      content: labeledContent,
    });

    console.log(
      `[${SOURCE}] passive message from ${event.userId} appended to ${sessionKey} — no inference`,
    );
  }

  /**
   * Flush any passive messages that were buffered during tool execution.
   * Appends them to the session in order, at a point where the tool_use/
   * tool_result invariant is satisfied.
   */
  private flushPassiveBuffer(sessionKey: string): void {
    const buffered = this.sessionState.drainPassiveBuffer(sessionKey);
    if (buffered.length === 0) return;

    for (const msg of buffered) {
      this.sessionManager.addMessage(sessionKey, {
        role: msg.role,
        content: msg.content,
      });
    }

    console.log(
      `[${SOURCE}] flushed ${buffered.length} buffered passive message(s) to ${sessionKey}`,
    );
  }

  /**
   * Check whether a session already exists in the session store.
   * Used to decide whether to inject a system prompt.
   *
   * We check the in-memory cache via getOrCreate — if getOrCreate would load
   * an existing session, it has messages already. We peek without creating
   * by trying to load via getHistory (empty = not loaded yet).
   */
  private sessionExists(sessionKey: string): boolean {
    // getHistory returns [] for unknown sessions without creating them
    const history = this.sessionManager.getHistory(sessionKey);
    return history.length > 0;
  }

    /** Save audio whose transcription failed, so it can be retried later. */
  private async saveFailedAudio(data: Buffer, mime: string): Promise<string> {
    const fs = await import('node:fs/promises');
    const dir = process.env.ETA_WORKSPACE
      ? `${process.env.ETA_WORKSPACE}/temp_attachments/voice`
      : '/tmp/eta_attachments/voice';
    await fs.mkdir(dir, { recursive: true });
    const ext = (mime.split('/')[1] ?? 'bin').split(';')[0];
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const filePath = `${dir}/voice_${stamp}.${ext}`;
    await fs.writeFile(filePath, data);
    console.log(`[${SOURCE}] saved failed voice audio to ${filePath}`);
    return filePath;
  }

/**
   * Build the user message content from a MessageReceivedEvent.
   *
   * - No media: plain string (text only)
   * - Image media: ContentPart[] with text + image parts (vision pipeline)
   * - Audio media: transcription via Whisper if configured, else placeholder
   * - Document media: plain string with placeholder text
   */
  private async buildUserContent(event: MessageReceivedEvent): Promise<string | ContentPart[]> {
    const { media } = event;
    const tz = this.config.timezone ?? 'America/New_York';

    if (!media) {
      return timestampMessage(event.content, tz);
    }

    // Images → multi-modal ContentPart[] for vision-capable models
    if (media.type.startsWith('image/')) {
      const parts: ContentPart[] = [];
      if (event.content) {
        parts.push({ type: 'text', text: event.content });
      }
      parts.push({
        type: 'image',
        imageBase64: media.data.toString('base64'),
        mimeType: media.type,
      });
      return timestampMessage(parts, tz);
    }

    // Audio → transcription via Whisper if configured
    if (media.type.startsWith('audio/')) {
      if (this.voiceTranscriber !== undefined) {
        try {
          const transcript = await this.voiceTranscriber.transcribe(media.data);
          return timestampMessage(
            `${event.content}\n[Voice message transcript: "${transcript}"]`.trim(),
            tz,
          );
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          console.warn(`[${SOURCE}] voice transcription failed: ${msg}`);
          // Persist the audio so the agent (or a human) can retry — previously
          // a failed transcription discarded the only copy.
          const savedPath = await this.saveFailedAudio(media.data, media.type).catch((e) => {
            console.warn(`[${SOURCE}] could not save failed voice audio: ${e instanceof Error ? e.message : String(e)}`);
            return undefined;
          });
          const where = savedPath ? `, audio saved to: ${savedPath}` : '';
          return timestampMessage(
            `${event.content}\n[Voice message: ${media.data.length} bytes, ${media.type} — transcription failed (${msg})${where}]`.trim(),
            tz,
          );
        }
      }
      return timestampMessage(
        `${event.content}\n[Voice message: ${media.data.length} bytes, ${media.type}]`.trim(),
        tz,
      );
    }

    // Documents and other attachments: save to temp file so agent can read it
    const tempDir = process.env.ETA_WORKSPACE
      ? `${process.env.ETA_WORKSPACE}/temp_attachments`
      : '/tmp/eta_attachments';
    const fs = await import('node:fs/promises');
    await fs.mkdir(tempDir, { recursive: true });

    // Generate filename: prefer original, fall back to timestamp + extension
    const ext = media.filename?.split('.').pop() ?? media.type.split('/')[1] ?? 'bin';
    const baseName = media.filename ?? `attachment_${Date.now()}.${ext}`;
    const filePath = `${tempDir}/${baseName}`;

    await fs.writeFile(filePath, media.data);
    console.log(`[agent-runtime] saved attachment to ${filePath}`);

    const fileIdNote = media.fileId ? `, fileId: ${media.fileId}` : '';
    return timestampMessage(
      `${event.content}\n[Attachment: ${media.type}, ${media.data.length} bytes, saved to: ${filePath}${fileIdNote}]`.trim(),
      tz,
    );
  }
}
