/**
 * src/subagents/manager.ts
 *
 * SubAgentManager — lifecycle management for in-process sub-agent runs.
 *
 * Each sub-agent is an isolated inference session that:
 *   1. Gets its own session key ("subagent:<runId>") and conversation history
 *   2. Shares the same EventBus, ToolRegistry, and ModelRouter as the parent
 *   3. Receives the same system prompt as the main agent (via ContextBuilder)
 *   4. Runs its task then announces the result back to the parent session
 *
 * Concurrency limit: MAX_CONCURRENT (10) simultaneous running sub-agents.
 * Sub-agents run in-process via async/await — NOT as child processes.
 *
 * Cancellation:
 *   kill() and timeout both add the runId to `cancelledRuns`.
 *   They also signal the AbortController so in-flight API requests are killed.
 *   InferenceLoop checks `isCancelled()` at the start of each iteration
 *   (between tool calls) and exits early. The AbortSignal cancels any
 *   in-flight HTTP request immediately.
 *
 * Announcement:
 *   On completion (any terminal status), a MessageSendEvent is emitted on
 *   the bus so channel plugins deliver it AND the relay fires for cross-bot
 *   communication. Falls back to session injection if bus delivery fails.
 */

import { randomUUID } from 'node:crypto';
import type { EventBus } from '../core/event-bus.js';
import type { ModelRouter } from '../providers/index.js';
import type { SessionManager } from '../sessions/index.js';
import { ToolRegistry, InferenceLoop } from '../tools/index.js';
import type { ContextBuilder } from '../runtime/context-builder.js';
import type { AgentConfig } from '../runtime/types.js';
import type { SubAgentConfig, SubAgentRun } from './types.js';
import type { ChannelActions } from '../channels/types.js';
import { MessageSendEvent } from '../core/event-types.js';
import { parseSessionKey } from '../core/session-key.js';

// ─── Constants ────────────────────────────────────────────────────────────────

/** Maximum number of simultaneously running sub-agents */
const MAX_CONCURRENT = 10;

/** Default timeout for spawn() in seconds */
const DEFAULT_TIMEOUT_SECONDS = 600;

/**
 * Hard cap on total iterations even with progress resets.
 * Prevents infinite loops when a sub-agent keeps "making progress" forever.
 * Set to 3× the configured maxToolIterations.
 */
const PROGRESS_HARD_CAP_MULTIPLIER = 3;

const SOURCE = 'sub-agent-manager';

// ─── SubAgentManager ──────────────────────────────────────────────────────────

export class SubAgentManager {
  /** All runs — keyed by runId */
  private readonly runs = new Map<string, SubAgentRun>();

  /**
   * Set of runIds that have been cancelled (via kill() or timeout).
   * InferenceLoop checks isCancelled() between tool-call iterations.
   */
  private readonly cancelledRuns = new Set<string>();

  /**
   * AbortControllers per runId — used to kill in-flight API requests
   * when a sub-agent is killed or times out.
   */
  private readonly abortControllers = new Map<string, AbortController>();

  /**
   * Timeout handles per runId — stored so we can clear them on early completion
   * (prevents the timeout from firing after a sub-agent has already finished).
   */
  private readonly timeoutHandles = new Map<string, ReturnType<typeof setTimeout>>();

  constructor(
    private readonly bus: EventBus,
    private readonly sessionManager: SessionManager,
    private readonly modelRouter: ModelRouter,
    private readonly toolRegistry: ToolRegistry,
    private readonly contextBuilder: ContextBuilder,
    private readonly agentConfig: AgentConfig,
    private readonly getChannelActions: (channelId: string) => ChannelActions | null,
  ) {}

  // ─── spawn() ────────────────────────────────────────────────────────────────

  /**
   * Spawn a new sub-agent. Returns immediately with the runId.
   *
   * The inference loop starts asynchronously in the background.
   * When complete (or failed/killed/timeout) the result is announced
   * back to the parent session as a user-role message.
   *
   * @throws If the concurrent sub-agent limit is reached.
   */
  async spawn(config: SubAgentConfig): Promise<{ runId: string; sessionKey: string }> {
    // Enforce concurrency limit
    const running = [...this.runs.values()].filter((r) => r.status === 'running');
    if (running.length >= MAX_CONCURRENT) {
      throw new Error(
        `Sub-agent concurrency limit reached (${MAX_CONCURRENT}). ` +
        `Kill a running sub-agent before spawning a new one.`,
      );
    }

    // Build the run record
    const runId = randomUUID();
    const sessionKey = `subagent:${runId}`;
    const model = config.model ?? this.agentConfig.model;

    const run: SubAgentRun = {
      runId,
      sessionKey,
      label: config.label,
      task: config.task,
      model,
      status: 'running',
      startedAt: Date.now(),
      parentSessionKey: config.parentSessionKey,
    };

    this.runs.set(runId, run);

    // Create AbortController for this run
    const abortController = new AbortController();
    this.abortControllers.set(runId, abortController);

    // Fire-and-forget — errors are caught inside runAgent()
    void this.runAgent(run, config, abortController);

    return { runId, sessionKey };
  }

  // ─── send() ─────────────────────────────────────────────────────────────────

  /**
   * Send a correction message into a running sub-agent's session and wait
   * for the sub-agent's response.
   *
   * Injects the message as a user turn and runs one inference cycle.
   * Uses its own AbortController tied to the run's cancellation state.
   *
   * @throws If the target sub-agent is not found or not running.
   */
  async send(
    target: string,
    message: string,
    timeoutSeconds: number = 300,
  ): Promise<string> {
    const run = this.get(target);
    if (!run) {
      throw new Error(`Sub-agent not found: ${target}`);
    }
    if (run.status !== 'running') {
      throw new Error(`Sub-agent '${target}' is not running (status: ${run.status})`);
    }

    // Inject the correction as a user message
    this.sessionManager.addMessage(run.sessionKey, { role: 'user', content: message });

    // Use the run's existing AbortController so kill() cancels send() too
    const abortController = this.abortControllers.get(run.runId);
    const abortSignal = abortController?.signal;

    // Run one inference turn
    const loop = new InferenceLoop();
    const isCancelled = () => this.cancelledRuns.has(run.runId);

    // Progress detection: reset iteration budget when subagent reports to parent
    const onProgress = (toolName: string, args: any): boolean => {
      if (toolName === 'message' && args.action === 'send' && args.target) {
        const parentUser = run.parentSessionKey.split(':').pop();
        if (args.target === parentUser || args.target === run.parentSessionKey) {
          return true;
        }
      }
      return false;
    };

    // Context ceiling for subagents — same hard threshold as main agent
    const sendHardThreshold = Math.min(this.agentConfig.compactionThreshold + 0.1, 0.95);
    const sendContextCeiling: import('../tools/inference-loop.js').ContextCeilingOptions = {
      ceiling: Math.floor(this.agentConfig.contextWindow * sendHardThreshold),
      instructions: this.agentConfig.compactionInstructions,
    };

    const inferencePromise = loop.run(
      run.sessionKey,
      run.model,
      this.sessionManager,
      this.modelRouter,
      this.toolRegistry,
      {
        sessionKey: run.sessionKey,
        workspaceDir: this.agentConfig.workspaceDir,
        bus: this.bus,
      },
      this.agentConfig.maxToolIterations,
      false, // no streaming
      isCancelled,
      undefined, // systemPromptTiers
      onProgress,
      sendContextCeiling,
      undefined, // hasPendingMessage
      abortSignal,
    );

    if (timeoutSeconds > 0) {
      const timeoutPromise = new Promise<never>((_, reject) =>
        setTimeout(
          () => reject(new Error(`send() timed out after ${timeoutSeconds}s`)),
          timeoutSeconds * 1000,
        ),
      );
      return Promise.race([inferencePromise, timeoutPromise]);
    }

    return inferencePromise;
  }

  // ─── list() ─────────────────────────────────────────────────────────────────

  /**
   * List all sub-agent runs, optionally filtered by parentSessionKey and/or status.
   */
  list(options?: { parentSessionKey?: string; status?: string }): SubAgentRun[] {
    let runs = [...this.runs.values()];

    if (options?.parentSessionKey !== undefined) {
      runs = runs.filter((r) => r.parentSessionKey === options.parentSessionKey);
    }

    if (options?.status !== undefined) {
      runs = runs.filter((r) => r.status === options.status);
    }

    return runs;
  }

  // ─── kill() ─────────────────────────────────────────────────────────────────

  /**
   * Kill a running sub-agent.
   *
   * Sets a cancellation flag, aborts in-flight API requests via AbortController,
   * and clears any pending timeout. The InferenceLoop exits at the next
   * cancellation check or immediately if mid-request.
   *
   * @param target  runId or sessionKey of the run to kill.
   * @returns       true if a running sub-agent was killed, false otherwise.
   */
  kill(target: string): boolean {
    const run = this.get(target);
    if (!run) return false;
    if (run.status !== 'running') return false;

    this.cancelRun(run.runId, 'killed');

    console.log(`[${SOURCE}] killed sub-agent ${run.runId} (${run.label})`);
    return true;
  }

  // ─── get() ──────────────────────────────────────────────────────────────────

  /**
   * Get a run by runId or sessionKey.
   */
  get(target: string): SubAgentRun | undefined {
    // Exact runId match
    if (this.runs.has(target)) {
      return this.runs.get(target);
    }

    // Linear scan by sessionKey (small map, fine)
    for (const run of this.runs.values()) {
      if (run.sessionKey === target) {
        return run;
      }
    }

    return undefined;
  }

  // ─── waitForCompletion() ────────────────────────────────────────────────────

  /**
   * Wait for a sub-agent run to reach a terminal state (done/failed/killed/timeout).
   * Polls the run status at 500ms intervals.
   *
   * @param runId       The run to wait for.
   * @param timeoutMs   Max time to wait (default: 60s). Returns null on timeout.
   * @returns           The completed run, or null if wait timed out.
   */
  async waitForCompletion(runId: string, timeoutMs: number = 60_000): Promise<SubAgentRun | null> {
    const deadline = Date.now() + timeoutMs;
    const pollMs = 500;

    while (Date.now() < deadline) {
      const run = this.runs.get(runId);
      if (!run) return null;
      if (run.status !== 'running') return run;
      await new Promise((resolve) => setTimeout(resolve, pollMs));
    }

    return null; // Timed out waiting
  }

  // ─── Private: cancelRun ──────────────────────────────────────────────────────

  /**
   * Cancel a run — shared logic for kill() and timeout.
   * Sets the cancellation flag, aborts in-flight requests, clears timeout,
   * and updates run status.
   */
  private cancelRun(runId: string, status: 'killed' | 'timeout', error?: string): void {
    const run = this.runs.get(runId);
    if (!run) return;

    // Mark as cancelled so isCancelled() returns true
    this.cancelledRuns.add(runId);

    // Abort in-flight API request
    const controller = this.abortControllers.get(runId);
    if (controller && !controller.signal.aborted) {
      controller.abort();
    }

    // Clear timeout handle if it exists (prevents double-fire)
    const timeout = this.timeoutHandles.get(runId);
    if (timeout) {
      clearTimeout(timeout);
      this.timeoutHandles.delete(runId);
    }

    // Update run state
    run.status = status;
    run.endedAt = run.endedAt ?? Date.now();
    if (error) run.error = error;
  }

  /**
   * Clean up controller/timeout maps after a run finishes (any terminal state).
   */
  private cleanupRun(runId: string): void {
    this.abortControllers.delete(runId);
    const timeout = this.timeoutHandles.get(runId);
    if (timeout) {
      clearTimeout(timeout);
      this.timeoutHandles.delete(runId);
    }
  }

  // ─── Private: runAgent ───────────────────────────────────────────────────────

  /**
   * Execute the sub-agent's inference loop.
   * Called fire-and-forget from spawn(). All errors are caught and turned into
   * terminal run states — they never propagate to the caller.
   */
  private async runAgent(
    run: SubAgentRun,
    config: SubAgentConfig,
    abortController: AbortController,
  ): Promise<void> {
    const timeoutMs =
      (config.timeoutSeconds ?? DEFAULT_TIMEOUT_SECONDS) > 0
        ? (config.timeoutSeconds ?? DEFAULT_TIMEOUT_SECONDS) * 1000
        : 0;

    // Set up timeout that actually cancels the run
    if (timeoutMs > 0) {
      const handle = setTimeout(() => {
        if (run.status !== 'running') return; // Already finished
        console.warn(
          `[${SOURCE}] sub-agent ${run.runId} (${run.label}) timed out after ` +
          `${config.timeoutSeconds ?? DEFAULT_TIMEOUT_SECONDS}s`,
        );
        this.cancelRun(
          run.runId,
          'timeout',
          `Timed out after ${config.timeoutSeconds ?? DEFAULT_TIMEOUT_SECONDS}s`,
        );
      }, timeoutMs);
      this.timeoutHandles.set(run.runId, handle);
    }

    try {
      // ── 1. Create session ──────────────────────────────────────────────────
      this.sessionManager.getOrCreate(run.sessionKey, this.agentConfig.id);

      // ── 2. Build system prompt (same persona as main agent) ────────────────
      const systemPrompt = await this.contextBuilder.buildSystemPrompt(
        run.sessionKey,
        'subagent',
        this.sessionManager,
      );
      this.sessionManager.addMessage(run.sessionKey, {
        role: 'system',
        content: systemPrompt,
      });

      // ── 3. Inject task as the first user message ───────────────────────────
      this.sessionManager.addMessage(run.sessionKey, {
        role: 'user',
        content: run.task,
      });

      // ── 4. Run inference loop ──────────────────────────────────────────────
      const loop = new InferenceLoop();
      const isCancelled = () => this.cancelledRuns.has(run.runId);

      // Progress callback with hard cap to prevent infinite loops
      const hardCap = this.agentConfig.maxToolIterations * PROGRESS_HARD_CAP_MULTIPLIER;
      let totalIterations = 0;
      const onProgress = (toolName: string, args: any): boolean => {
        totalIterations++;
        if (totalIterations >= hardCap) {
          console.warn(
            `[${SOURCE}] sub-agent ${run.runId} hit hard iteration cap (${hardCap}) — ` +
            `no more progress resets`,
          );
          return false; // Stop resetting
        }

        // Detect message tool calls to parent session (progress reporting)
        if (toolName === 'message' && args.action === 'send' && args.target) {
          const parentUser = run.parentSessionKey.split(':').pop();
          if (args.target === parentUser || args.target === run.parentSessionKey) {
            return true; // This is progress — reset iteration budget
          }
        }
        return false;
      };

      // Context ceiling for subagents
      const spawnHardThreshold = Math.min(this.agentConfig.compactionThreshold + 0.1, 0.95);
      const spawnContextCeiling: import('../tools/inference-loop.js').ContextCeilingOptions = {
        ceiling: Math.floor(this.agentConfig.contextWindow * spawnHardThreshold),
        instructions: this.agentConfig.compactionInstructions,
      };

      // When noTools is set, use an empty registry — structural guarantee
      // that the sub-agent cannot execute any tools, regardless of prompt.
      const effectiveRegistry = config.noTools
        ? new ToolRegistry()
        : this.toolRegistry;

      const result = await loop.run(
        run.sessionKey,
        run.model,
        this.sessionManager,
        this.modelRouter,
        effectiveRegistry,
        {
          sessionKey: run.sessionKey,
          workspaceDir: this.agentConfig.workspaceDir,
          bus: this.bus,
        },
        this.agentConfig.maxToolIterations,
        false, // no streaming for sub-agents
        isCancelled,
        undefined, // systemPromptTiers
        onProgress,
        spawnContextCeiling,
        undefined, // hasPendingMessage
        abortController.signal,
      );

      // ── 5. Handle cancellation that occurred mid-loop ──────────────────────
      if (this.cancelledRuns.has(run.runId)) {
        // Status already set by cancelRun() — don't override
        // Announce timeout (but not kill — kill is intentional)
        if (run.status === 'timeout') {
          this.announceToParent(run);
        }
        return;
      }

      // ── 6. Mark complete and announce ─────────────────────────────────────
      run.status = 'done';
      run.result = result;
      run.endedAt = Date.now();

      console.log(
        `[${SOURCE}] sub-agent ${run.runId} (${run.label}) completed in ` +
        `${run.endedAt - run.startedAt}ms`,
      );

      this.announceToParent(run);
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);

      if (this.cancelledRuns.has(run.runId)) {
        // Already cancelled — status set by cancelRun()
        // Announce timeout (but not kill)
        if (run.status === 'timeout') {
          this.announceToParent(run);
        }
        return;
      }

      // Abort errors from our own AbortController are cancellations, not failures
      if (
        abortController.signal.aborted ||
        (err instanceof Error && (err.name === 'AbortError' || errMsg.includes('aborted')))
      ) {
        if (run.status === 'running') {
          run.status = 'killed';
          run.endedAt = Date.now();
        }
        return;
      }

      run.status = 'failed';
      run.error = errMsg;
      run.endedAt = Date.now();

      console.error(
        `[${SOURCE}] sub-agent ${run.runId} (${run.label}) ${run.status}: ${run.error}`,
      );

      this.announceToParent(run);
    } finally {
      // ── 7. Cleanup ─────────────────────────────────────────────────────────
      this.cleanupRun(run.runId);

      if (config.cleanup === 'delete') {
        try {
          this.sessionManager.archive(run.sessionKey);
        } catch {
          // Non-fatal — session cleanup is best-effort
        }
      }
    }
  }

  // ─── Private: announceToParent ───────────────────────────────────────────────

  /**
   * Send a completion message to the parent session via the event bus.
   *
   * Uses parseSessionKey() to extract channel and target from the parent
   * session key, supporting all known formats.
   *
   * Falls back to session injection if bus delivery fails.
   */
  private async announceToParent(run: SubAgentRun): Promise<void> {
    let content: string;
    let icon: string;

    switch (run.status) {
      case 'done':
        icon = '✅';
        content = `Sub-agent "${run.label}" completed\n${run.result ?? '(no output)'}`;
        break;
      case 'timeout':
        icon = '⏰';
        content = `Sub-agent "${run.label}" timed out\n${run.error ?? 'Timed out'}`;
        break;
      case 'failed':
        icon = '❌';
        content = `Sub-agent "${run.label}" failed\n${run.error ?? 'Unknown error'}`;
        break;
      default:
        // 'killed' and 'running' should not reach here
        return;
    }

    try {
      const parsed = parseSessionKey(run.parentSessionKey);

      if (!parsed.channel || !parsed.target) {
        console.warn(
          `[${SOURCE}] cannot route announcement — session key "${run.parentSessionKey}" ` +
          `has no channel/target (prefix: ${parsed.prefix})`,
        );
        this.fallbackToSessionInjection(run, content, icon);
        return;
      }

      // Emit via bus — channel plugin handles the actual send,
      // and relay subscriptions fire for cross-bot communication.
      const fullMessage = `${icon} ${content}`;
      const sessionKey = `${parsed.channel}:${parsed.target}`;
      const evt = new MessageSendEvent(
        parsed.channel, parsed.target, fullMessage, undefined, undefined,
        SOURCE, sessionKey,
      );
      (evt as any).silent = true; // Don't send notification sound
      await this.bus.emit(evt);

      console.log(
        `[${SOURCE}] announced sub-agent ${run.runId} result via bus → ${parsed.channel}:${parsed.target}`,
      );
    } catch (err) {
      // Non-fatal — if channel send fails, fall back to session injection
      console.warn(
        `[${SOURCE}] failed to announce via channel, falling back to session injection:`,
        err,
      );
      this.fallbackToSessionInjection(run, content, icon);
    }
  }

  /**
   * Fallback method: inject completion message directly into session history
   * when channel-based delivery fails.
   */
  private fallbackToSessionInjection(run: SubAgentRun, content: string, icon?: string): void {
    try {
      // Ensure parent session exists
      const parentHistory = this.sessionManager.getHistory(run.parentSessionKey);
      if (parentHistory.length === 0) {
        this.sessionManager.getOrCreate(run.parentSessionKey, this.agentConfig.id);
      }

      const fullContent = icon ? `${icon} ${content}` : content;
      this.sessionManager.addMessage(run.parentSessionKey, {
        role: 'user',
        content: fullContent,
      });

      console.log(
        `[${SOURCE}] announced sub-agent ${run.runId} result to parent ${run.parentSessionKey} (session injection fallback)`,
      );
    } catch (err) {
      console.error(
        `[${SOURCE}] fallback session injection failed for '${run.parentSessionKey}':`,
        err,
      );
    }
  }
}
