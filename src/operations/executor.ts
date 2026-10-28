/**
 * src/operations/executor.ts
 *
 * OperationExecutor — the unified inference management layer for Eta.
 *
 * Every inference request flows through here: channel messages, scheduled jobs,
 * sub-agent turns, mesh tasks, module-initiated inference. The executor handles:
 *
 *   1. Session setup (existing, isolated, or seeded from anchor)
 *   2. Tiered system prompt building (cache-aware)
 *   3. Overhead measurement for compaction budget
 *   4. Pre-inference session repair
 *   5. Compaction triggers
 *   6. Context ceiling enforcement
 *   7. InferenceLoop dispatch
 *   8. Result delivery routing
 *   9. Session cleanup
 *
 * Concurrency model:
 *   - Per-session serialization: operations on the same session execute sequentially
 *   - Cross-session parallelism: operations on different sessions interleave at
 *     I/O boundaries (Node.js Promise concurrency)
 *   - Priority ordering within each session's queue
 *   - Global concurrency limit to prevent unbounded parallel inference
 *
 * Heritage: PhoenixSector World.queueOperation() / SerializationRegistry
 */

import { randomUUID } from 'node:crypto';

import type { EventBus } from '../core/event-bus.js';
import { MessageSendEvent, messageToText } from '../core/index.js';
import type { SessionManager } from '../sessions/index.js';
import type { SessionOverrideManager } from '../sessions/session-overrides.js';
import { repairHistory } from '../sessions/repair.js';
import type { SessionMessage } from '../sessions/types.js';
import type { ModelRouter } from '../providers/index.js';
import type { ContextBuilder } from '../runtime/context-builder.js';
import type { SystemPromptTier } from '../providers/types.js';
import { ToolRegistry, InferenceLoop, IterationLimitError } from '../tools/index.js';
import type { ContextCeilingOptions } from '../tools/inference-loop.js';
import { timestampMessage } from '../runtime/timestamp.js';

import type {
  Operation,
  OperationDescriptor,
  OperationResult,
  OperationStatus,
  SessionStrategy,
  ChainResult,
  OperationChain,
} from './types.js';
import { OperationError, OperationPriority } from './types.js';
import { OperationQueue } from './queue.js';
import type { QueueEntry } from './queue.js';
import {
  OperationStartEvent,
  OperationCompleteEvent,
  OperationErrorEvent,
  BackpressureEvent,
} from './events.js';
import { MetricsCollector } from './metrics.js';
import type { OperationMetrics, OperationSummary } from './metrics.js';

const SOURCE = 'executor';

// ─── Backpressure Thresholds ──────────────────────────────────────────────────

const BACKPRESSURE_SOFT = 5;
const BACKPRESSURE_HARD = 15;

// ─── Config ───────────────────────────────────────────────────────────────────

export interface ExecutorConfig {
  /** Agent ID (for session creation) */
  agentId: string;

  /** Default model (from agent config) */
  model: string;

  /** Workspace directory */
  workspaceDir: string;

  /** Max tool iterations per operation (from agent config) */
  maxToolIterations: number;

  /** Context window size in tokens */
  contextWindow: number;

  /** Compaction threshold (fraction of context window) */
  compactionThreshold: number;

  /** Custom compaction instructions */
  compactionInstructions?: string;

  /** Maximum concurrent operations across all sessions */
  maxConcurrent?: number;

  /** IANA timezone for message timestamps. Default: 'America/New_York' */
  timezone?: string;
}

// ─── Running Operation ────────────────────────────────────────────────────────

interface RunningOperation {
  operation: Operation;
  sessionKey: string;
  startTime: number;
}

// ─── Cleanup Timer ────────────────────────────────────────────────────────────

interface CleanupTimer {
  sessionKey: string;
  timer: ReturnType<typeof setTimeout>;
}

// ─── Executor ─────────────────────────────────────────────────────────────────

export class OperationExecutor {
  /** Per-session operation queues */
  private queues = new Map<string, OperationQueue>();

  /** Currently executing operations (one per session key) */
  private active = new Map<string, RunningOperation>();

  /** Global concurrency semaphore */
  private activeSemaphore = 0;

  /** Max concurrent operations */
  private readonly maxConcurrent: number;

  /** Session cleanup timers (for TTL-based cleanup) */
  private cleanupTimers = new Map<string, CleanupTimer>();

  /** Metrics collector — tracks latency, throughput, error rates */
  readonly metrics = new MetricsCollector();

  /** Session override manager — per-session config overrides */
  private overrideManager: SessionOverrideManager | null = null;

  constructor(
    private readonly sessionManager: SessionManager,
    private readonly contextBuilder: ContextBuilder,
    private readonly modelRouter: ModelRouter,
    private readonly toolRegistry: ToolRegistry,
    private readonly bus: EventBus,
    private readonly config: ExecutorConfig,
  ) {
    this.maxConcurrent = config.maxConcurrent ?? 4;
  }

  /**
   * Set the session override manager.
   * Called during boot after SessionOverrideManager is created.
   */
  setOverrideManager(manager: SessionOverrideManager): void {
    this.overrideManager = manager;
  }

  // ─── Submit ───────────────────────────────────────────────────────────────

  /**
   * Submit an operation for execution.
   * Returns a promise that resolves when the operation completes.
   */
  async submit(descriptor: OperationDescriptor): Promise<OperationResult> {
    const operation: Operation = {
      ...descriptor,
      id: randomUUID(),
    };

    // Resolve the target session key
    const sessionKey = this.resolveSessionKey(operation);

    // Check backpressure
    const queue = this.getOrCreateQueue(sessionKey);

    if (queue.depth >= BACKPRESSURE_HARD) {
      throw new OperationError(
        operation.id,
        'BACKPRESSURE',
        `Session queue depth ${queue.depth} exceeds hard limit (${BACKPRESSURE_HARD}). Operation rejected.`,
      );
    }

    if (queue.depth >= BACKPRESSURE_SOFT && operation.source === 'mesh-task') {
      const peerId = operation.metadata?.peerId as string | undefined;
      if (peerId) {
        this.bus.emitSync(
          new BackpressureEvent(
            peerId,
            queue.depth,
            this.activeSemaphore,
            this.maxConcurrent,
            `Queue depth ${queue.depth}/${BACKPRESSURE_HARD}. ` +
              `${this.activeSemaphore}/${this.maxConcurrent} active operations. ` +
              `Consider deferring non-urgent tasks.`,
          ),
        );
      }
    }

    // Enqueue and drain
    const resultPromise = queue.enqueue(operation);
    this.drain(sessionKey);
    return resultPromise;
  }

  // ─── Chain Submit ─────────────────────────────────────────────────────────

  /**
   * Submit an operation chain — structured sequence where each step's
   * output feeds the next step's input.
   */
  async submitChain(
    chain: OperationChain,
    context: { input: string },
  ): Promise<ChainResult> {
    const chainId = randomUUID();
    const stepResults: OperationResult[] = [];

    for (let i = 0; i < chain.steps.length; i++) {
      const step = chain.steps[i];

      // Template substitution
      const message = this.resolveTemplate(step.messageTemplate, {
        input: context.input,
        steps: stepResults,
      });

      try {
        let result: OperationResult;

        if (step.target === 'local') {
          result = await this.submit({
            source: 'module',
            label: `chain:${chainId}:${step.label}`,
            session: step.session,
            message,
            model: step.model,
            priority: step.priority,
            delivery: { mode: 'return' },
          });
        } else {
          // Cross-runtime: emit a mesh task event.
          // The mesh channel handler picks this up and dispatches to the peer.
          // For now, this is a placeholder — actual mesh dispatch will be wired
          // when the mesh task handler is integrated in Phase 5.
          throw new Error(
            `Cross-runtime chain steps not yet implemented (target: ${step.target}). ` +
              `Wire mesh dispatch in Phase 5.`,
          );
        }

        stepResults.push(result);
      } catch (err) {
        // Chain halts on error — return partial results
        return {
          chainId,
          steps: stepResults,
          status: 'error',
          failedStep: i,
        };
      }
    }

    // Deliver final result
    if (stepResults.length > 0) {
      const finalResult = stepResults[stepResults.length - 1];
      await this.deliverResult(
        { delivery: chain.delivery, id: chainId } as Operation,
        finalResult.response,
        finalResult.sessionKey,
      );
    }

    return {
      chainId,
      steps: stepResults,
      status: 'complete',
    };
  }

  // ─── Drain ────────────────────────────────────────────────────────────────

  /**
   * Drain loop — starts execution for sessions with queued work.
   * Called after every submit and every operation completion.
   */
  private drain(sessionKey?: string): void {
    const keys = sessionKey ? [sessionKey] : [...this.queues.keys()];

    for (const key of keys) {
      // Already running on this session?
      if (this.active.has(key)) continue;

      // Global concurrency limit?
      if (this.activeSemaphore >= this.maxConcurrent) return;

      const queue = this.queues.get(key);
      if (!queue || queue.isEmpty) continue;

      const entry = queue.dequeue()!;
      this.activeSemaphore++;
      this.active.set(key, {
        operation: entry.operation,
        sessionKey: key,
        startTime: Date.now(),
      });

      // Fire-and-forget — completion triggers drain again
      this.execute(entry.operation, key)
        .then((result) => entry.resolve(result))
        .catch((err) => entry.reject(err instanceof Error ? err : new Error(String(err))))
        .finally(() => {
          this.active.delete(key);
          this.activeSemaphore--;
          this.drain(key); // Process next in this session's queue
          this.drain(); // Check if other sessions can start now
        });
    }
  }

  // ─── Execute ──────────────────────────────────────────────────────────────

  /**
   * The unified execution path. Every operation goes through this.
   */
  private async execute(operation: Operation, sessionKey: string): Promise<OperationResult> {
    const startTime = Date.now();

    this.bus.emitSync(new OperationStartEvent(operation, sessionKey));
    console.log(
      `[${SOURCE}] op:${operation.id.slice(0, 8)} ${operation.source}:${operation.label} ` +
        `session:${sessionKey} priority:${operation.priority} — executing`,
    );

    try {
      // ── 1. Session setup ──────────────────────────────────────────────
      await this.setupSession(operation, sessionKey);

      // ── 2. Build tiered system prompt (every turn, cache-aware) ───────
      const channel = this.resolveChannel(operation);
      const messageText =
        operation.message === undefined
          ? undefined
          : typeof operation.message === 'string'
            ? operation.message
            : messageToText(operation.message);

      const systemPromptTiers = await this.contextBuilder.buildSystemPromptTiered(
        sessionKey,
        channel,
        this.sessionManager,
        messageText,
      );

      // ── 3. Measure overhead for compaction budget ─────────────────────
      {
        let overheadEstimate = this.contextBuilder.estimateOverheadTokens(systemPromptTiers);
        const schemas = this.toolRegistry.getSchemas();
        const toolSchemaChars = JSON.stringify(schemas).length;
        overheadEstimate += Math.ceil((toolSchemaChars / 4) * 1.4);
        this.sessionManager.setSystemPromptOverhead(sessionKey, overheadEstimate);
      }

      // ── 4. Inject user message (if provided) ────────────────────────────
      // When message is omitted, the caller is responsible for adding messages
      // to the session before submit(). Used by AgentRuntime which manages its
      // own message flow (voice transcription, image parts, group chat draining).
      if (operation.message !== undefined) {
        const tz = this.config.timezone ?? 'America/New_York';
        this.sessionManager.addMessage(sessionKey, {
          role: 'user',
          content: timestampMessage(operation.message, tz),
        });
      }

      if (operation.prepareMessages) {
        await operation.prepareMessages();
      }

      // ── 5. Pre-inference repair ───────────────────────────────────────
      this.repairSession(sessionKey);

      // ── 5b. Nothing-to-answer guard ───────────────────────────────────
      // If history ends with a final assistant reply (no pending tool calls),
      // there is no user turn to answer — e.g. an earlier op in this session
      // already answered the message this op was queued for. Calling the
      // model now would send an assistant-terminated conversation, which
      // Anthropic rejects as prefill (400). Skip quietly.
      {
        const history = this.sessionManager.getHistory(sessionKey);
        const last = history[history.length - 1];
        if (
          last &&
          last.role === 'assistant' &&
          !(last.toolCalls && last.toolCalls.length > 0)
        ) {
          const durationMs = Date.now() - startTime;
          console.log(
            `[${SOURCE}] op:${operation.id.slice(0, 8)} skipped — history already ends with an ` +
              `assistant reply (nothing new to answer)`,
          );
          const skippedResult: OperationResult = {
            operationId: operation.id,
            sessionKey,
            response: '',
            status: 'complete',
            durationMs,
            skipped: true,
          };
          this.bus.emitSync(new OperationCompleteEvent(operation, skippedResult));
          return skippedResult;
        }
      }

      // ── 6. Compact if needed ──────────────────────────────────────────
      if (this.sessionManager.shouldCompact(sessionKey)) {
        console.log(`[${SOURCE}] compacting session ${sessionKey}`);
        await this.sessionManager.compact(sessionKey, this.modelRouter);
      }

      // ── 7. Context ceiling ────────────────────────────────────────────
      const hardThreshold = Math.min(this.config.compactionThreshold + 0.1, 0.95);
      const contextCeiling: ContextCeilingOptions = {
        ceiling: Math.floor(this.config.contextWindow * hardThreshold),
        instructions: operation.contextCeilingInstructions ?? this.config.compactionInstructions,
        onTriggered: operation.onContextCeiling,
      };

      // ── 8. Run inference loop ─────────────────────────────────────────
      const loop = new InferenceLoop();

      // Get effective model and thinking config from override manager
      // Operation-level overrides take precedence over session overrides
      const sessionOverride = this.overrideManager?.getOverride(sessionKey);
      const model = operation.model
        ?? sessionOverride?.config.model
        ?? this.config.model;
      const thinking = operation.thinking
        ?? sessionOverride?.config.thinking;
      const maxTokens = operation.maxTokens
        ?? sessionOverride?.config.maxTokens;

      // Log if using override
      if (sessionOverride) {
        console.log(
          `[${SOURCE}] op:${operation.id.slice(0, 8)} using session override: ` +
          `model=${model}, thinking=${thinking?.effort ? `effort=${thinking.effort}` : thinking?.budgetTokens ?? 0}`,
        );
      }

      // If tools disabled, pass an empty registry
      const registry = operation.tools === false ? new ToolRegistry() : this.toolRegistry;

      const response = await loop.run(
        sessionKey,
        model,
        this.sessionManager,
        this.modelRouter,
        registry,
        { sessionKey, workspaceDir: this.config.workspaceDir, bus: this.bus },
        operation.maxIterations ?? this.config.maxToolIterations,
        operation.streaming ?? false,
        operation.isCancelled,
        systemPromptTiers,
        operation.onProgress,
        contextCeiling,
        typeof operation.checkPendingMessages === 'function'
          ? operation.checkPendingMessages
          : operation.checkPendingMessages
            ? () => this.hasQueuedMessages(sessionKey)
            : undefined,
        operation.abortSignal,
        thinking,
        maxTokens,
      );

      const durationMs = Date.now() - startTime;

      // ── 9. Handle interrupted tool chain ──────────────────────────────
      if (response === '' && loop.lastExit !== 'complete' && !(operation.isCancelled?.() ?? false)) {
        console.log(`[${SOURCE}] op:${operation.id.slice(0, 8)} loop exited early (${loop.lastExit})`);
        this.repairSession(sessionKey);
        return {
          operationId: operation.id,
          sessionKey,
          response: '',
          status: 'complete',
          durationMs,
        };
      }

      // ── 10. Route result ──────────────────────────────────────────────
      await this.deliverResult(operation, response, sessionKey);

      // ── 11. Schedule cleanup ──────────────────────────────────────────
      this.scheduleCleanup(operation, sessionKey);

      const result: OperationResult = {
        operationId: operation.id,
        sessionKey,
        response,
        status: 'complete',
        durationMs,
      };

      console.log(
        `[${SOURCE}] op:${operation.id.slice(0, 8)} ${operation.source}:${operation.label} ` +
          `session:${sessionKey} priority:${operation.priority} status:complete ${durationMs}ms`,
      );
      this.bus.emitSync(new OperationCompleteEvent(operation, result));
      this.metrics.record(operation, result);
      return result;
    } catch (err) {
      const durationMs = Date.now() - startTime;

      // ── IterationLimitError — special handling ──────────────────────
      if (err instanceof IterationLimitError) {
        this.repairSession(sessionKey);

        if (operation.delivery.mode === 'channel') {
          // Executor owns button delivery for channel-mode operations
          const continueMsg = err.lastContent
            ? `${err.lastContent}\n\n⚠️ _Turn limit reached — still more work to do._`
            : `⚠️ _Turn limit reached mid-task. Continue?_`;

          const sendEvent = new MessageSendEvent(
            operation.delivery.channel,
            operation.delivery.target,
            continueMsg,
            undefined,
            undefined,
            SOURCE,
            sessionKey,
          );
          (sendEvent as any).buttons = [
            [
              { text: '▶️ Continue', callbackData: 'continue_iteration' },
              { text: '⏹️ Stop', callbackData: 'stop_iteration' },
            ],
          ];
          this.bus.emitSync(sendEvent);

          const result: OperationResult = {
            operationId: operation.id,
            sessionKey,
            response: err.lastContent,
            status: 'error',
            error: 'iteration_limit',
            durationMs,
          };
          this.bus.emitSync(new OperationErrorEvent(operation, err, sessionKey));
          this.metrics.record(operation, result);
          return result;
        }

        // For return-mode operations, re-throw so the caller's catch block
        // can handle buttons/UX directly (e.g. AgentRuntime DM/group paths)
        throw err;
      }

      // ── All other errors ──────────────────────────────────────────────
      const errResult: OperationResult = {
        operationId: operation.id,
        sessionKey,
        response: '',
        status: 'error',
        error: err instanceof Error ? err.message : String(err),
        durationMs,
      };
      console.error(
        `[${SOURCE}] op:${operation.id.slice(0, 8)} ${operation.source}:${operation.label} ` +
          `session:${sessionKey} priority:${operation.priority} status:error ${durationMs}ms: ` +
          `${err instanceof Error ? err.message : err}`,
      );
      this.bus.emitSync(new OperationErrorEvent(operation, err, sessionKey));
      this.metrics.record(operation, errResult);
      throw err;
    }
  }

  // ─── Session Setup ────────────────────────────────────────────────────────

  private async setupSession(operation: Operation, sessionKey: string): Promise<void> {
    const strategy = operation.session;
    const channel = this.resolveChannel(operation);

    switch (strategy.mode) {
      case 'existing': {
        // Session MUST already exist. Error back to the initiator if not.
        const history = this.sessionManager.getHistory(sessionKey);
        if (history.length === 0) {
          throw new OperationError(
            operation.id,
            'SESSION_NOT_FOUND',
            `Operation targets existing session '${sessionKey}' but it doesn't exist or is empty. ` +
              `Use mode 'isolated' or 'seeded' to create a new session.`,
          );
        }
        break;
      }

      case 'isolated': {
        // Fresh session with system prompt
        this.sessionManager.getOrCreate(sessionKey, this.config.agentId);
        const systemPrompt = await this.contextBuilder.buildSystemPrompt(
          sessionKey,
          channel,
          this.sessionManager,
        );
        this.sessionManager.addMessage(sessionKey, {
          role: 'system',
          content: systemPrompt,
        });
        break;
      }

      case 'seeded': {
        // Fresh session seeded with messages from source session anchor forward
        this.sessionManager.getOrCreate(sessionKey, this.config.agentId);

        // Inject system prompt
        const systemPrompt = await this.contextBuilder.buildSystemPrompt(
          sessionKey,
          channel,
          this.sessionManager,
        );
        this.sessionManager.addMessage(sessionKey, {
          role: 'system',
          content: systemPrompt,
        });

        // Seed from anchor forward — error if source or anchor missing
        const sourceHistory = this.sessionManager.getHistory(strategy.seedFrom);
        if (sourceHistory.length === 0) {
          throw new OperationError(
            operation.id,
            'SESSION_NOT_FOUND',
            `Seeded operation references source session '${strategy.seedFrom}' which doesn't exist.`,
          );
        }

        const seeded = this.extractFromAnchor(sourceHistory, strategy.anchorMessageId);
        if (seeded === null) {
          throw new OperationError(
            operation.id,
            'ANCHOR_NOT_FOUND',
            `Anchor message '${strategy.anchorMessageId}' not found in session '${strategy.seedFrom}'. ` +
              `It may have been compacted.`,
          );
        }

        for (const msg of seeded) {
          this.sessionManager.addMessage(sessionKey, msg);
        }
        break;
      }
    }
  }

  // ─── Anchor Extraction ────────────────────────────────────────────────────

  /**
   * Extract messages from anchor forward.
   * Finds the message with anchorMessageId, then copies all user/assistant
   * text messages from that point onward. Tool call/result sequences are
   * collapsed into lightweight stubs. System messages are skipped.
   *
   * Returns null if anchor not found.
   */
  private extractFromAnchor(
    messages: SessionMessage[],
    anchorMessageId: string,
  ): Array<{ role: 'user' | 'assistant'; content: string }> | null {
    const anchorIdx = messages.findIndex((m) => m.id === anchorMessageId);
    if (anchorIdx === -1) return null;

    const result: Array<{ role: 'user' | 'assistant'; content: string }> = [];

    for (let i = anchorIdx; i < messages.length; i++) {
      const msg = messages[i];
      if (msg.role === 'system') continue;

      // Collapse tool sequences into stubs
      if (msg.role === 'assistant' && msg.toolCalls?.length) {
        const toolNames = msg.toolCalls.map((tc) => tc.name).join(', ');
        result.push({
          role: 'assistant',
          content: `[Used tools: ${toolNames}]`,
        });
        // Skip corresponding tool_result messages
        while (i + 1 < messages.length && messages[i + 1].role === 'tool') i++;
        continue;
      }

      if (msg.role === 'user' || msg.role === 'assistant') {
        const text = typeof msg.content === 'string' ? msg.content : messageToText(msg.content);
        if (text) {
          result.push({ role: msg.role, content: text });
        }
      }
    }

    return result;
  }

  // ─── Delivery ─────────────────────────────────────────────────────────────

  private async deliverResult(
    operation: Pick<Operation, 'id' | 'delivery'>,
    response: string,
    sessionKey: string,
  ): Promise<void> {
    const trimmed = response.trim();
    const isSilent = trimmed === 'SILENT' || trimmed === 'HEARTBEAT_OK';

    switch (operation.delivery.mode) {
      case 'return':
        // Caller gets the response via Promise resolution — nothing to do
        break;

      case 'channel':
        if (!isSilent) {
          this.bus.emitSync(
            new MessageSendEvent(
              operation.delivery.channel,
              operation.delivery.target,
              response,
              undefined,
              undefined,
              SOURCE,
              sessionKey,
            ),
          );
        } else {
          console.log(`[${SOURCE}] model chose silence for ${sessionKey} — no response emitted`);
        }
        break;

      case 'announce':
        if (!isSilent) {
          this.bus.emitSync(
            new MessageSendEvent(
              operation.delivery.channel,
              operation.delivery.to,
              response,
              undefined,
              undefined,
              SOURCE,
              sessionKey,
            ),
          );
        }
        break;

      case 'none':
        break;
    }
  }

  // ─── Session Repair ───────────────────────────────────────────────────────

  private repairSession(sessionKey: string): void {
    const history = this.sessionManager.getHistory(sessionKey);
    if (history.length === 0) return;

    const { messages: repaired, repaired: didRepair } = repairHistory(history);
    if (didRepair) {
      console.warn(
        `[${SOURCE}] repaired orphaned tool_use in session ${sessionKey} — ` +
          `${history.length} msgs → ${repaired.length} msgs`,
      );
      const session = this.sessionManager.getOrCreate(sessionKey, this.config.agentId);
      session.messages = repaired;
      session.metadata.messageCount = repaired.length;
      // Persist repair to disk so it survives crashes between repair and next addMessage
      try {
        this.sessionManager.saveSession(sessionKey);
      } catch (err) {
        console.error(`[${SOURCE}] failed to persist repair for ${sessionKey}:`, err);
      }
    }
  }

  // ─── Session Cleanup ──────────────────────────────────────────────────────

  private scheduleCleanup(operation: Operation, sessionKey: string): void {
    const cleanup = operation.cleanup ?? this.defaultCleanup(operation.session.mode);

    switch (cleanup.mode) {
      case 'dispose':
        // Immediate cleanup — but don't dispose existing sessions
        if (operation.session.mode !== 'existing') {
          this.disposeSession(sessionKey);
        }
        break;

      case 'ttl': {
        const minutes = cleanup.minutes ?? 5;
        // Clear any existing timer for this session
        const existing = this.cleanupTimers.get(sessionKey);
        if (existing) clearTimeout(existing.timer);

        const timer = setTimeout(() => {
          this.cleanupTimers.delete(sessionKey);
          // Only dispose if not currently active
          if (!this.active.has(sessionKey)) {
            this.disposeSession(sessionKey);
          }
        }, minutes * 60_000);
        // Don't hold the process open for cleanup timers
        if (timer.unref) timer.unref();
        this.cleanupTimers.set(sessionKey, { sessionKey, timer });
        break;
      }

      case 'keep':
        // Do nothing
        break;
    }
  }

  private defaultCleanup(mode: string): { mode: 'ttl'; minutes: number } | { mode: 'keep' } {
    if (mode === 'existing') return { mode: 'keep' };
    return { mode: 'ttl', minutes: 5 };
  }

  private disposeSession(sessionKey: string): void {
    // SessionManager doesn't have a delete method — sessions are persisted.
    // For now, just log. Full session lifecycle management is a future concern.
    console.log(`[${SOURCE}] session ${sessionKey} marked for cleanup (TTL expired)`);
  }

  // ─── Helpers ──────────────────────────────────────────────────────────────

  /**
   * Resolve the target session key from the operation's session strategy.
   */
  private resolveSessionKey(operation: Operation): string {
    switch (operation.session.mode) {
      case 'existing':
        return operation.session.key;
      case 'isolated':
        return `${operation.session.prefix}:${operation.id}`;
      case 'seeded':
        return `${operation.session.prefix}:${operation.id}`;
    }
  }

  /**
   * Map operation source to a channel name for ContextBuilder.
   */
  private resolveChannel(operation: Pick<Operation, 'source' | 'delivery'>): string {
    if (operation.delivery.mode === 'channel') return operation.delivery.channel;
    if (operation.delivery.mode === 'announce') return operation.delivery.channel;

    switch (operation.source) {
      case 'channel':
        return 'telegram'; // Fallback — channel delivery should have the real channel
      case 'scheduler':
        return 'scheduler';
      case 'subagent':
        return 'subagent';
      case 'mesh-task':
        return 'mesh-task';
      case 'module':
        return 'module';
      default:
        return 'unknown';
    }
  }

  /**
   * Resolve template interpolation for chain steps.
   */
  private resolveTemplate(
    template: string,
    context: { input: string; steps: OperationResult[] },
  ): string {
    let result = template.replace(/\$\{input\}/g, context.input);

    // Replace ${steps[N].response} patterns
    result = result.replace(/\$\{steps\[(\d+)\]\.response\}/g, (_, idx) => {
      const i = parseInt(idx, 10);
      return context.steps[i]?.response ?? `[step ${i} not available]`;
    });

    return result;
  }

  /**
   * Check if a session has queued messages (for pending message detection).
   */
  private hasQueuedMessages(sessionKey: string): boolean {
    const queue = this.queues.get(sessionKey);
    return queue ? !queue.isEmpty : false;
  }

  private getOrCreateQueue(sessionKey: string): OperationQueue {
    let queue = this.queues.get(sessionKey);
    if (!queue) {
      queue = new OperationQueue();
      this.queues.set(sessionKey, queue);
    }
    return queue;
  }

  // ─── Observability ────────────────────────────────────────────────────────

  /** Get snapshot of active operations */
  getActive(): ReadonlyArray<{
    operationId: string;
    sessionKey: string;
    label: string;
    source: string;
    priority: number;
    durationMs: number;
  }> {
    const now = Date.now();
    return [...this.active.values()].map((r) => ({
      operationId: r.operation.id,
      sessionKey: r.sessionKey,
      label: r.operation.label,
      source: r.operation.source,
      priority: r.operation.priority,
      durationMs: now - r.startTime,
    }));
  }

  /** Get snapshot of all queued operations */
  getQueued(): ReadonlyArray<{
    sessionKey: string;
    depth: number;
    operations: ReadonlyArray<{ label: string; priority: number; age: number }>;
  }> {
    return [...this.queues.entries()]
      .filter(([, q]) => !q.isEmpty)
      .map(([key, q]) => ({
        sessionKey: key,
        depth: q.depth,
        operations: q.peek(),
      }));
  }

  /** Get executor stats (live state + historical metrics) */
  getStats(): {
    activeCount: number;
    maxConcurrent: number;
    totalQueued: number;
    sessionCount: number;
    metrics: OperationMetrics;
  } {
    let totalQueued = 0;
    for (const q of this.queues.values()) totalQueued += q.depth;

    return {
      activeCount: this.activeSemaphore,
      maxConcurrent: this.maxConcurrent,
      totalQueued,
      sessionCount: this.queues.size,
      metrics: this.metrics.getMetrics(),
    };
  }

  /**
   * Get recent operations (lightweight — no full metrics snapshot).
   */
  getRecentOps(limit?: number): OperationSummary[] {
    return this.metrics.getRecent(limit);
  }

  /** Shutdown — reject all pending operations */
  shutdown(reason: string = 'executor shutting down'): void {
    for (const [, queue] of this.queues) {
      queue.rejectAll(reason);
    }
    for (const [, timer] of this.cleanupTimers) {
      clearTimeout(timer.timer);
    }
    this.cleanupTimers.clear();
    this.queues.clear();
  }
}
