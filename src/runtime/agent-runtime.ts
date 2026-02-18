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
import { MessageReceivedEvent, MessageSendEvent, ErrorEvent } from '../core/event-types.js';
import type { ModelRouter } from '../providers/index.js';
import type { SessionManager } from '../sessions/index.js';
import type { ToolRegistry } from '../tools/index.js';
import { InferenceLoop } from '../tools/index.js';
import type { AgentConfig } from './types.js';
import type { ContextBuilder } from './context-builder.js';

const SOURCE = 'agent-runtime';

// ─── AgentRuntime ─────────────────────────────────────────────────────────────

export class AgentRuntime {
  /** Per-session lock: prevents concurrent inference on the same session */
  private readonly inFlight = new Set<string>();

  constructor(
    private readonly config: AgentConfig,
    private readonly bus: EventBus,
    private readonly sessionManager: SessionManager,
    private readonly modelRouter: ModelRouter,
    private readonly toolRegistry: ToolRegistry,
    private readonly contextBuilder: ContextBuilder,
  ) {}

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
    const sessionKey = this.resolveSessionKey(event.channel, event.userId);

    // ── Concurrency guard ──────────────────────────────────────────────────
    if (this.inFlight.has(sessionKey)) {
      console.warn(
        `[${SOURCE}] dropping message — inference already in-flight for ${sessionKey}`,
      );
      return;
    }
    this.inFlight.add(sessionKey);

    try {
      await this.processMessage(event, sessionKey);
    } catch (err) {
      const error = err instanceof Error ? err : new Error(String(err));
      console.error(`[${SOURCE}] unhandled error in session ${sessionKey}:`, error);
      this.bus.emitSync(
        new ErrorEvent(SOURCE, error, 'error', SOURCE, sessionKey),
      );

      // Best-effort: tell the user something went wrong
      this.bus.emitSync(
        new MessageSendEvent(
          event.channel,
          event.userId,
          '⚠️ An error occurred processing your message. Please try again.',
          undefined,
          undefined,
          SOURCE,
          sessionKey,
        ),
      );
    } finally {
      this.inFlight.delete(sessionKey);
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

    // ── 3. Add user message ────────────────────────────────────────────────
    const userContent = this.buildUserContent(event);
    this.sessionManager.addMessage(sessionKey, {
      role: 'user',
      content: userContent,
    });

    // ── 4. Compact if needed ───────────────────────────────────────────────
    if (this.sessionManager.shouldCompact(sessionKey)) {
      console.log(`[${SOURCE}] compacting session ${sessionKey}`);
      await this.sessionManager.compact(sessionKey, this.modelRouter);
    }

    // ── 5. Run inference loop (streaming enabled for progressive display) ──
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
    );

    // ── 6. Emit response ───────────────────────────────────────────────────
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
   * Currently: plain text. Media is appended as a note (full pipeline in M7+).
   */
  private buildUserContent(event: MessageReceivedEvent): string {
    const parts: string[] = [event.content];

    if (event.media) {
      parts.push(`\n[Media attachment: ${event.media.type}, ${event.media.data.length} bytes]`);
    }

    return parts.join('');
  }
}
