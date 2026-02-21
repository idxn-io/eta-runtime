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
import { repairHistory } from '../sessions/repair.js';
import { ContextOverflowError } from '../providers/index.js';
import type { ModelRouter } from '../providers/index.js';
import type { SessionManager } from '../sessions/index.js';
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
  /** Per-session lock: prevents concurrent inference on the same session */
  private readonly inFlight = new Set<string>();

  /** Per-session message queue: messages received while inference is in-flight */
  private readonly messageQueue = new Map<string, MessageReceivedEvent[]>();

  /** Per-session cancellation tokens — checked by InferenceLoop between iterations */
  readonly cancellationTokens = new Map<string, { cancelled: boolean }>();

  /** Optional command router — handles slash commands before inference */
  private commandRouter: CommandRouter | null = null;

  constructor(
    private readonly config: AgentConfig,
    private readonly bus: EventBus,
    private readonly sessionManager: SessionManager,
    private readonly modelRouter: ModelRouter,
    private readonly toolRegistry: ToolRegistry,
    private readonly contextBuilder: ContextBuilder,
    private readonly voiceTranscriber?: Transcriber,
  ) {}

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
    const token = this.cancellationTokens.get(sessionKey);
    if (!token) return false;
    token.cancelled = true;
    this.inFlight.delete(sessionKey);
    this.messageQueue.delete(sessionKey);

    // Repair orphaned tool_use blocks left by the cancelled inference.
    // Without this, the next inference turn would hit Anthropic's invariant
    // violation (tool_use without matching tool_result).
    this.repairSession(sessionKey);

    // Emit cancellation event so channel plugins can clear streaming/progress state.
    // Parse channel and userId from sessionKey format "main:<channel>:<userId>".
    const parts = sessionKey.split(':');
    const channel = parts[1] ?? '';
    const userId = parts[2] ?? '';
    this.bus.emitSync(
      new InferenceCancelledEvent(channel, userId, SOURCE, sessionKey),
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
    if (event.passive) {
      await this.appendPassiveMessage(event, sessionKey);
      return;
    }

    // ── Concurrency guard with queuing ───────────────────────────────────────
    if (this.inFlight.has(sessionKey)) {
      const queue = this.messageQueue.get(sessionKey) ?? [];
      queue.push(event);
      this.messageQueue.set(sessionKey, queue);
      console.log(
        `[${SOURCE}] queued message — inference in-flight for ${sessionKey} (queue depth: ${queue.length})`,
      );
      return;
    }
    this.inFlight.add(sessionKey);

    try {
      await this.processMessage(event, sessionKey);

      // Process any queued messages that arrived during inference
      while (this.messageQueue.has(sessionKey)) {
        const queue = this.messageQueue.get(sessionKey)!;
        if (queue.length === 0) {
          this.messageQueue.delete(sessionKey);
          break;
        }
        const nextEvent = queue.shift()!;
        if (queue.length === 0) this.messageQueue.delete(sessionKey);
        console.log(
          `[${SOURCE}] processing queued message for ${sessionKey}`,
        );
        await this.processMessage(nextEvent, sessionKey);
      }
    } catch (err) {
      const error = err instanceof Error ? err : new Error(String(err));

      // ── Context overflow recovery ───────────────────────────────────────
      // If the inference loop couldn't recover via emergency compaction,
      // the session is in an unrecoverable state. Roll back recent messages
      // to bring it back under the context window and notify the user.
      if (err instanceof ContextOverflowError) {
        console.error(
          `[${SOURCE}] context overflow in ${sessionKey} — rolling back to recover`,
        );

        // Find and remove messages that pushed us over. Start from the end:
        // pop tool results, assistant tool_use messages, and the last user message
        // until we're back to a clean conversational state.
        const history = this.sessionManager.getHistory(sessionKey);
        let rollbackCount = 0;
        for (let i = history.length - 1; i >= 0; i--) {
          const msg = history[i];
          rollbackCount++;
          // Stop after rolling back through the user message that triggered this turn
          if (msg.role === 'user') break;
        }

        if (rollbackCount > 0) {
          const removed = this.sessionManager.popMessages(sessionKey, rollbackCount);
          console.warn(
            `[${SOURCE}] rolled back ${removed.length} messages from ${sessionKey}`,
          );
        }

        // Repair any orphaned tool_use blocks left by the rollback
        this.repairSession(sessionKey);

        this.bus.emitSync(
          new ErrorEvent(SOURCE, error, 'error', SOURCE, sessionKey),
        );

        this.bus.emitSync(
          new MessageSendEvent(
            event.channel,
            event.userId,
            `⚠️ Context overflow — your message plus the conversation history exceeded the model's context window. ` +
            `I've rolled back the last turn and compacted the session. Please try again (your message was not lost, ` +
            `but you'll need to re-send it).`,
            undefined,
            undefined,
            SOURCE,
            sessionKey,
          ),
        );
      } else {
        console.error(`[${SOURCE}] unhandled error in session ${sessionKey}:`, error);
        this.bus.emitSync(
          new ErrorEvent(SOURCE, error, 'error', SOURCE, sessionKey),
        );

        // Best-effort: tell the user something went wrong
        this.bus.emitSync(
          new MessageSendEvent(
            event.channel,
            event.userId,
            `⚠️ Error: ${error.message.slice(0, 200)}`,
            undefined,
            undefined,
            SOURCE,
            sessionKey,
          ),
        );
      }
    } finally {
      this.inFlight.delete(sessionKey);
      this.messageQueue.delete(sessionKey); // Clear queue on error too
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
    const cancellationToken = { cancelled: false };
    this.cancellationTokens.set(sessionKey, cancellationToken);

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
        () => {
          const queue = this.messageQueue.get(sessionKey);
          return queue !== undefined && queue.length > 0;
        },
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
      this.cancellationTokens.delete(sessionKey);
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
