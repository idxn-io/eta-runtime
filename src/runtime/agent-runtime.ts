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
 * - Trigger compaction if approaching the context window limit
 * - Run the inference→tool loop via InferenceLoop
 * - Emit MessageSendEvent with the final response
 * - Isolate errors — handler failures emit ErrorEvent and return, never crash
 *
 * Session key format: "main:<channel>:<userId>"
 * e.g. "main:telegram:123456789"
 *
 * Design:
 * - One message at a time per session (no concurrent inference on same session)
 *   — enforced by a per-session in-flight Set
 * - Streaming is TODO (M6 uses non-streaming route() for correctness first)
 *   The channel plugin's InferenceChunkEvent support is available for M7+
 * - No sub-agents, no scheduler, no self-mod (those are M7-M10)
 */

import type { EventBus } from '../core/event-bus.js';
import { MessageReceivedEvent, MessageSendEvent, ErrorEvent, InferenceCancelledEvent } from '../core/event-types.js';
import type { ContentPart } from '../core/event-types.js';
import { parseSessionKey } from '../core/session-key.js';
import { repairHistory } from '../sessions/repair.js';
import { ContextOverflowError } from '../providers/index.js';
import type { ModelRouter } from '../providers/index.js';
import type { SessionManager } from '../sessions/index.js';
import { SessionStateStore } from '../sessions/session-state.js';
import type { ToolRegistry } from '../tools/index.js';
import { InferenceLoop } from '../tools/index.js';
import type { AgentConfig } from './types.js';
import type { ContextBuilder } from './context-builder.js';
/** Duck-typed transcriber — works with VoiceTranscriber or WhisperServiceClient */
interface Transcriber {
  transcribe(audio: Buffer): Promise<string>;
}

import type { CommandRouter } from './command-router.js';

const SOURCE = 'agent-runtime';

// ─── AgentRuntime ─────────────────────────────────────────────────────────────

export class AgentRuntime {
  /** Optional command router — handles slash commands before inference */
  private commandRouter: CommandRouter | null = null;

  /**
   * ECS-style session state store — all per-session runtime state lives here.
   * Replaces the previous scattered Maps/Sets (inFlight, messageQueue,
   * cancellationTokens, abortControllers, groupDelayTimers, waitingForSubstance).
   */
  readonly sessionState: SessionStateStore;

  /**
   * Dedup tracker for bot messages in group chats.
   * Tracks the last message from each bot per session to filter out
   * summary/echo messages that follow the full response.
   * Key: "{sessionKey}:{userId}", Value: { timestamp, contentLength }
   */
  private readonly botMessageDedup = new Map<string, { timestamp: number; contentLength: number }>();

  constructor(
    private readonly config: AgentConfig,
    private readonly bus: EventBus,
    private readonly sessionManager: SessionManager,
    private readonly modelRouter: ModelRouter,
    private readonly toolRegistry: ToolRegistry,
    private readonly contextBuilder: ContextBuilder,
    private readonly voiceTranscriber?: Transcriber,
    sessionState?: SessionStateStore,
  ) {
    // Use provided store or create one with group session keys from config
    const groupKeys = config.chatRelay?.map(r => r.sessionKey) ?? [];
    this.sessionState = sessionState ?? new SessionStateStore(groupKeys);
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

      // Only inject if this session already exists (don't create sessions
      // just because a cron job sent a message to a chat we haven't opened)
      if (!this.sessionExists(targetSessionKey)) return;

      // Don't double-record: if the message tool was called from within the
      // target session's own inference, the tool call is already in history
      // (as a tool_use/tool_result pair). Only inject for cross-session sends
      // (cron jobs, sub-agents, etc.).
      const callerKey = (event as any).callerSessionKey as string | undefined;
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
   *   6. Compact if threshold exceeded
   *   7. Run inference loop
   *   8. Emit MessageSendEvent with response
   */
  async handleMessage(event: MessageReceivedEvent): Promise<void> {
    // Use event's sessionKey if provided (group chats set chat-scoped keys),
    // otherwise derive from channel + userId (DMs)
    const sessionKey = event.sessionKey
      ? (event.sessionKey.startsWith('main:') ? event.sessionKey : `main:${event.sessionKey}`)
      : this.resolveSessionKey(event.channel, event.userId);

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

      // ── Bot message dedup: filter summary echoes ──────────────────────────
      // Some bots (e.g. Helix) send a full response followed by a condensed
      // summary to the same group chat within seconds. The summary adds no
      // information and wastes context tokens. Detect and skip it:
      // same bot + same session + within 10s + new message significantly shorter.
      const contentText = typeof event.content === 'string' ? event.content : '';
      const dedupKey = `${sessionKey}:${event.userId}`;
      const prev = this.botMessageDedup.get(dedupKey);
      const now = Date.now();

      if (prev && (now - prev.timestamp) < 10_000 && contentText.length > 0) {
        // New message is a likely summary if it's less than 60% of the previous length
        if (contentText.length < prev.contentLength * 0.6) {
          console.log(
            `[${SOURCE}] dedup: dropping likely summary from bot ${event.userId} in ${sessionKey} ` +
            `(${contentText.length} chars < 60% of ${prev.contentLength} chars, ${now - prev.timestamp}ms apart)`,
          );
          // Update timestamp but keep the longer message's length as reference
          prev.timestamp = now;
          return;
        }
      }

      // Track this message for future dedup checks
      if (contentText.length > 0) {
        this.botMessageDedup.set(dedupKey, { timestamp: now, contentLength: contentText.length });
      }

      // Clean up old entries periodically (purge entries older than 30s)
      if (this.botMessageDedup.size > 50) {
        const stale: string[] = [];
        this.botMessageDedup.forEach((val, key) => {
          if (now - val.timestamp > 30_000) stale.push(key);
        });
        stale.forEach(key => this.botMessageDedup.delete(key));
      }

      // Append to session so context is available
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
      const depth = this.sessionState.enqueue(sessionKey, event);
      console.log(
        `[${SOURCE}] queued message — inference in-flight for ${sessionKey} (queue depth: ${depth})`,
      );
      return;
    }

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

  // ─── Group Chat Helpers ────────────────────────────────────────────────────

  // isGroupSession and abortInference are now handled by SessionStateStore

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
      this.sessionState.endInference(sessionKey);
      this.sessionState.setWaitingForSubstance(sessionKey, false);
    }
  }

  /**
   * Run inference for a group session where messages are already in the session.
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

    const systemPromptTiers = await this.contextBuilder.buildSystemPromptTiered(
      sessionKey, channel, this.sessionManager, event.content,
    );

    {
      let overheadEstimate = this.contextBuilder.estimateOverheadTokens(systemPromptTiers);
      const schemas = this.toolRegistry.getSchemas();
      const toolSchemaChars = JSON.stringify(schemas).length;
      overheadEstimate += Math.ceil((toolSchemaChars / 4) * 1.4);
      this.sessionManager.setSystemPromptOverhead(sessionKey, overheadEstimate);
    }

    this.repairSession(sessionKey);

    if (this.sessionManager.shouldCompact(sessionKey)) {
      console.log(`[${SOURCE}] compacting session ${sessionKey}`);
      await this.sessionManager.compact(sessionKey, this.modelRouter);
    }

    try {
      const hardThreshold = Math.min(this.config.compactionThreshold + 0.1, 0.95);
      const contextCeilingOptions: import('../tools/inference-loop.js').ContextCeilingOptions = {
        ceiling: Math.floor(this.config.contextWindow * hardThreshold),
        instructions: this.config.compactionInstructions,
      };

      const loop = new InferenceLoop();
      const response = await loop.run(
        sessionKey,
        this.config.model,
        this.sessionManager,
        this.modelRouter,
        this.toolRegistry,
        {
          sessionKey,
          workspaceDir: this.config.workspaceDir,
          bus: this.bus,
        },
        this.config.maxToolIterations,
        true,
        () => inference.cancellationToken.cancelled,
        systemPromptTiers,
        undefined,
        contextCeilingOptions,
        () => this.sessionState.hasQueuedMessages(sessionKey),
        inference.abortController?.signal,
      );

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

    // ── 2b. Build tiered system prompt for cache-aware providers ──────────
    // Built fresh each turn (volatile tier changes), but static/semi-static
    // tiers will hit the provider's prompt cache on subsequent turns.
    const systemPromptTiers = await this.contextBuilder.buildSystemPromptTiered(
      sessionKey,
      channel,
      this.sessionManager,
      event.content,
    );

    // ── 2c. Measure system prompt overhead for compaction budget ─────────
    // This gives the compactor a direct measurement of the irreducible cost
    // (system prompt + tool schemas) so it can set an overhead-aware
    // preservation budget. Measured from the actual tiers + tool schemas,
    // not derived from the gap between real and heuristic token counts
    // (which drifts due to chars/4 underestimation).
    {
      let overheadEstimate = this.contextBuilder.estimateOverheadTokens(systemPromptTiers);
      // Add tool schema overhead: JSON-serialized schemas are sent with every
      // inference call. Estimate from the registry's schema list.
      const schemas = this.toolRegistry.getSchemas();
      const toolSchemaChars = JSON.stringify(schemas).length;
      overheadEstimate += Math.ceil((toolSchemaChars / 4) * 1.4);
      this.sessionManager.setSystemPromptOverhead(sessionKey, overheadEstimate);
    }

    // ── 3. Add user message ──────────────────────────────────────────────
    // buildUserContent returns string for text-only, ContentPart[] for images, async for voice
    const userContent = await this.buildUserContent(event);
    this.sessionManager.addMessage(sessionKey, {
      role: 'user',
      content: userContent,
    });

    // ── 5. Pre-inference repair ─────────────────────────────────────────────
    // Always repair before inference — catches orphaned tool_use from prior turns
    // that formed while the session was in memory (not caught by cold-load repair).
    this.repairSession(sessionKey);

    // ── 6. Compact if needed ───────────────────────────────────────────────
    if (this.sessionManager.shouldCompact(sessionKey)) {
      console.log(`[${SOURCE}] compacting session ${sessionKey}`);
      await this.sessionManager.compact(sessionKey, this.modelRouter);
    }

    // ── 7. Run inference loop (streaming enabled for progressive display) ──
    // Get the inference component from session state (already created by handleMessage)
    const inference = this.sessionState.get(sessionKey).inference;
    const cancellationToken = inference?.cancellationToken ?? { cancelled: false };

    try {
      // Context ceiling: hard threshold at which the inference loop forces a
      // progress summary instead of continuing tool calls. This creates a clean
      // compaction boundary mid-loop. Computed as compactionThreshold + 0.1
      // (capped at 0.95) × contextWindow.
      const hardThreshold = Math.min(this.config.compactionThreshold + 0.1, 0.95);
      const contextCeilingOptions: import('../tools/inference-loop.js').ContextCeilingOptions = {
        ceiling: Math.floor(this.config.contextWindow * hardThreshold),
        instructions: this.config.compactionInstructions,
      };

      const loop = new InferenceLoop();
      const response = await loop.run(
        sessionKey,
        this.config.model,
        this.sessionManager,
        this.modelRouter,
        this.toolRegistry,
        {
          sessionKey,
          workspaceDir: this.config.workspaceDir,
          bus: this.bus,
        },
        this.config.maxToolIterations,
        true, // streaming=true: emit InferenceChunkEvent so channel plugins can stream
        () => cancellationToken.cancelled,
        systemPromptTiers,
        undefined, // onProgress — not used in main agent
        contextCeilingOptions,
        // hasPendingMessage — check if user sent a message while we're mid-tool-chain
        () => this.sessionState.hasQueuedMessages(sessionKey),
      );

      // ── 7b. Handle interrupted tool chain ─────────────────────────────────
      // If the loop was interrupted by a pending message (returned empty string
      // while not cancelled), repair orphaned tool_use blocks before the queued
      // message gets processed in the while loop in handleMessage().
      if (response === '' && !cancellationToken.cancelled) {
        console.log(`[${SOURCE}] inference loop interrupted by pending message — repairing session`);
        this.repairSession(sessionKey);
        // Don't emit a response — the queued message will trigger the next turn
        return;
      }

      // ── 8. Emit response (skip if cancelled — /stop already sent confirmation) ──
      // SILENT / HEARTBEAT_OK: model chose not to respond. Don't emit a message.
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
    } finally {
      // Inference cleanup handled by handleMessage's finally block
    }
  }

  /**
   * Append a passive message to session history without triggering inference.
   * Used for bot-to-bot messages in group chats — the content is visible in
   * context for future turns but no response is generated.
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

    this.sessionManager.addMessage(sessionKey, {
      role: 'user',
      content: labeledContent,
    });

    console.log(
      `[${SOURCE}] passive message from ${event.userId} appended to ${sessionKey} — no inference`,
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

    if (!media) {
      return event.content;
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
      return parts;
    }

    // Audio → transcription via Whisper if configured
    if (media.type.startsWith('audio/')) {
      if (this.voiceTranscriber !== undefined) {
        try {
          const transcript = await this.voiceTranscriber.transcribe(media.data);
          return `${event.content}\n[Voice message transcript: "${transcript}"]`.trim();
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          console.warn(`[${SOURCE}] voice transcription failed: ${msg}`);
          return `${event.content}\n[Voice message: ${media.data.length} bytes, ${media.type} — transcription failed]`.trim();
        }
      }
      return `${event.content}\n[Voice message: ${media.data.length} bytes, ${media.type}]`.trim();
    }

    // Documents and other attachments: text placeholder
    return `${event.content}\n[Attachment: ${media.type}, ${media.data.length} bytes]`.trim();
  }
}
