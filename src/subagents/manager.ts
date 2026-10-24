/**
 * src/subagents/manager.ts
 *
 * SubAgentManager — lifecycle management for in-process sub-agent runs.
 *
 * Each sub-agent is an isolated inference session that:
 *   1. Gets its own session key ("subagent:<runId>") and conversation history
 *   2. Shares the host agent's context (persona, tools, model preferences)
 *   3. Receives the same system prompt as the main agent (via ContextBuilder)
 *   4. Runs its task then announces the result back to the parent session
 *
 * Concurrency limit: MAX_CONCURRENT (10) simultaneous running sub-agents.
 * Sub-agents run in-process via async/await — NOT as child processes.
 *
 * Cancellation:
 *   kill() and timeout both add the runId to `cancelledRuns`.
 *   They also signal the AbortController so in-flight API requests are killed.
 *   The executor's isCancelled callback checks `cancelledRuns` between tool
 *   call iterations. The AbortSignal cancels any in-flight HTTP request.
 *
 * Announcement:
 *   On completion (any terminal status), a MessageSendEvent is emitted on
 *   the bus so channel plugins deliver it AND the relay fires for cross-bot
 *   communication. Falls back to session injection if bus delivery fails.
 *
 * Phase 3 migration: inference runs through OperationExecutor instead of
 * direct InferenceLoop instantiation. The executor owns context setup,
 * compaction, repair, tiered system prompts, and the inference loop.
 * The manager owns lifecycle: spawn, kill, timeout, announcement.
 */

import { randomUUID } from 'node:crypto';
import type { EventBus } from '../core/event-bus.js';
import type { SessionManager } from '../sessions/index.js';
import type { ContextBuilder } from '../runtime/context-builder.js';
import type { AgentConfig } from '../runtime/types.js';
import type { OperationExecutor } from '../operations/index.js';
import { OperationPriority } from '../operations/index.js';
import type { OperationDescriptor } from '../operations/types.js';
import type { SubAgentConfig, SubAgentRun } from './types.js';
import type { ChannelActions } from '../channels/types.js';
import { MessageSendEvent } from '../core/event-types.js';
import { parseSessionKey } from '../core/session-key.js';
import { IterationLimitError } from '../tools/index.js';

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

/**
 * Sub-agents get a larger per-run iteration budget than interactive turns:
 * they do long build/test chains with no human to send "continue".
 * Budget = maxToolIterations × this (50 → 150 by default).
 */
const SUBAGENT_ITERATION_MULTIPLIER = 3;

/**
 * Max automatic resumes after the context ceiling forces a progress summary.
 * Each resume starts from a compacted session. Override with
 * ETA_SUBAGENT_MAX_CEILING_RESUMES (0 disables auto-resume).
 */
const DEFAULT_MAX_CEILING_RESUMES = 5;
function maxCeilingResumes(): number {
  const v = Number(process.env.ETA_SUBAGENT_MAX_CEILING_RESUMES);
  return Number.isFinite(v) && v >= 0 ? Math.floor(v) : DEFAULT_MAX_CEILING_RESUMES;
}

/** Forced-summary instructions for sub-agents: they will be resumed, so the summary is a handoff. */
const SUBAGENT_CEILING_INSTRUCTIONS =
  'Context window is nearly full. Stop calling work tools. Write a HANDOFF for yourself: ' +
  'what is done (with file paths / commit hashes), key facts and ids discovered, what is ' +
  'in progress, and the exact next steps. Your session will be compacted and you will be ' +
  'resumed automatically to continue the task — this is NOT the end of the task, so do not ' +
  'write a final report yet.';

/** Message used to resume a sub-agent after a ceiling-forced summary + compaction. */
const SUBAGENT_RESUME_MESSAGE =
  '[SYSTEM: Your session was compacted after the context ceiling. You have been resumed. ' +
  'Re-read your handoff summary above (and any progress files you keep), then continue ' +
  'the original task from where you left off. Only produce a final report when the task ' +
  'is actually complete or genuinely blocked.]';

const SOURCE = 'sub-agent-manager';

/**
 * How sub-agent completions are announced (env ETA_SUBAGENT_ANNOUNCE):
 *  - 'wake' (default): submit into the parent session so the parent agent runs
 *     a turn on the result; raw channel post only as fallback.
 *  - 'post': legacy — raw silent post to the parent's channel, no wake.
 *  - 'both': wake the parent AND post the raw result.
 */
type AnnounceMode = 'wake' | 'post' | 'both';
function announceMode(): AnnounceMode {
  const v = (process.env.ETA_SUBAGENT_ANNOUNCE ?? '').toLowerCase();
  return v === 'post' || v === 'both' ? v : 'wake';
}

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

  /**
   * Operation executor — late-bound because the executor is created after
   * SubAgentManager in the boot sequence (executor needs fully-populated
   * ToolRegistry which depends on sub-agent tools being registered first).
   */
  private executor: OperationExecutor | null = null;

  constructor(
    private readonly bus: EventBus,
    private readonly sessionManager: SessionManager,
    private readonly contextBuilder: ContextBuilder,
    private readonly agentConfig: AgentConfig,
    private readonly getChannelActions: (channelId: string) => ChannelActions | null,
  ) {}

  /**
   * Set the operation executor (called after boot creates the executor).
   * Must be called before any spawn() or send() calls.
   */
  setExecutor(executor: OperationExecutor): void {
    this.executor = executor;
  }

  private requireExecutor(): OperationExecutor {
    if (!this.executor) {
      throw new Error('SubAgentManager: executor not set — call setExecutor() before spawn/send');
    }
    return this.executor;
  }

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
   * Submits an operation to the executor targeting the existing sub-agent session.
   * The executor handles: tiered system prompts, compaction, repair, context
   * ceiling, and the inference loop.
   *
   * @throws If the target sub-agent is not found or not running.
   */
  async send(
    target: string,
    message: string,
    timeoutSeconds: number = 300,
  ): Promise<string> {
    const executor = this.requireExecutor();
    const run = this.get(target);
    if (!run) {
      throw new Error(`Sub-agent not found: ${target}`);
    }
    if (run.status !== 'running' && run.status !== 'paused') {
      throw new Error(`Sub-agent '${target}' is not running (status: ${run.status})`);
    }

    // Resuming a paused run: it's live again until this send settles.
    const resuming = run.status === 'paused';
    if (resuming) {
      run.status = 'running';
      run.pausedReason = undefined;
      if (!this.abortControllers.has(run.runId)) {
        this.abortControllers.set(run.runId, new AbortController());
      }
    }

    // Use the run's existing AbortController so kill() cancels send() too
    const abortController = this.abortControllers.get(run.runId);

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

    const operationPromise = executor.submit({
      source: 'subagent',
      label: `send:${run.label}`,
      session: { mode: 'existing', key: run.sessionKey },
      message,
      model: run.model,
      priority: OperationPriority.SUBAGENT_SEND,
      delivery: { mode: 'return' },
      streaming: false,
      cleanup: { mode: 'keep' }, // sub-agent session persists across sends
      isCancelled: () => this.cancelledRuns.has(run.runId),
      abortSignal: abortController?.signal,
      onProgress,
      timeoutSeconds,
      maxIterations: this.agentConfig.maxToolIterations * SUBAGENT_ITERATION_MULTIPLIER,
    }).then(
      (result) => {
        if (resuming && run.status === 'running') {
          // Resumed run finished its work in this send.
          run.status = 'done';
          run.result = result.response;
          run.endedAt = Date.now();
          this.cleanupRun(run.runId);
        }
        return result.response;
      },
      (err) => {
        if (run.status === 'running' && err instanceof IterationLimitError) {
          // Ran out again — pause and hand back to the parent.
          run.status = 'paused';
          run.pausedReason = `Iteration budget (${err.iterationBudget}) reached mid-task`;
          run.result = err.lastContent || run.result;
          return `${err.lastContent ?? ''}\n\n[paused: ${run.pausedReason} — send again to continue]`.trim();
        }
        if (resuming && run.status === 'running') {
          run.status = 'failed';
          run.error = err instanceof Error ? err.message : String(err);
          run.endedAt = Date.now();
          this.cleanupRun(run.runId);
        }
        throw err;
      },
    );

    if (timeoutSeconds > 0) {
      const timeoutPromise = new Promise<never>((_, reject) =>
        setTimeout(
          () => reject(new Error(`send() timed out after ${timeoutSeconds}s`)),
          timeoutSeconds * 1000,
        ),
      );
      return Promise.race([operationPromise, timeoutPromise]);
    }

    return operationPromise;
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
    if (run.status !== 'running' && run.status !== 'paused') return false;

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
      const executor = this.requireExecutor();

      // ── 1. Pre-create session with system prompt ─────────────────────────
      // The session key must be known at spawn time (returned to caller for
      // send/history). We create the session and inject the system prompt here,
      // then use 'existing' mode so the executor targets the known session key.
      // The executor handles: tiered prompts, overhead, compaction, repair,
      // context ceiling, and the inference loop.
      this.sessionManager.getOrCreate(run.sessionKey, this.agentConfig.id);
      const systemPrompt = await this.contextBuilder.buildSystemPrompt(
        run.sessionKey,
        'subagent',
        this.sessionManager,
      );
      this.sessionManager.addMessage(run.sessionKey, {
        role: 'system',
        content: systemPrompt,
      });

      // ── 2. Progress callback with hard cap ─────────────────────────────────
      const iterationBudget = this.agentConfig.maxToolIterations * SUBAGENT_ITERATION_MULTIPLIER;
      const hardCap = iterationBudget * PROGRESS_HARD_CAP_MULTIPLIER;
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

      // ── 3. Submit to executor ──────────────────────────────────────────────
      // Uses 'existing' mode targeting the pre-created session above.
      // The executor handles: tiered system prompts, overhead measurement,
      // compaction, repair, context ceiling, and the inference loop.
      let ceilingHit = false;
      const baseOp: Omit<OperationDescriptor, 'message'> = {
        source: 'subagent',
        label: `spawn:${run.label}`,
        session: { mode: 'existing', key: run.sessionKey },
        model: run.model,
        priority: OperationPriority.SUBAGENT_SPAWN,
        maxIterations: iterationBudget,
        delivery: { mode: 'return' },
        streaming: false,
        // noTools: structural guarantee — executor uses empty tool registry
        tools: config.noTools ? false : undefined,
        cleanup: { mode: 'keep' }, // manager handles session cleanup in finally block
        isCancelled: () => this.cancelledRuns.has(run.runId),
        abortSignal: abortController.signal,
        onProgress,
        metadata: { runId: run.runId },
        onContextCeiling: () => { ceilingHit = true; },
        contextCeilingInstructions: SUBAGENT_CEILING_INSTRUCTIONS,
      };

      let opResult = await executor.submit({ ...baseOp, message: run.task });

      // ── 4. Auto-resume after context ceiling ──────────────────────────────
      // The ceiling forces a progress summary and returns it as if complete.
      // For sub-agents that's a handoff, not a result: resume (the executor
      // compacts the session first) until real completion or the cap.
      const resumeCap = maxCeilingResumes();
      let resumes = 0;
      while (
        ceilingHit &&
        resumes < resumeCap &&
        !this.cancelledRuns.has(run.runId)
      ) {
        ceilingHit = false;
        resumes++;
        run.ceilingResumes = resumes;
        console.log(
          `[${SOURCE}] sub-agent ${run.runId} (${run.label}) hit context ceiling — ` +
          `auto-resume ${resumes}/${resumeCap}`,
        );
        opResult = await executor.submit({
          ...baseOp,
          label: `resume${resumes}:${run.label}`,
          message: SUBAGENT_RESUME_MESSAGE,
        });
      }
      if (ceilingHit && !this.cancelledRuns.has(run.runId)) {
        console.warn(
          `[${SOURCE}] sub-agent ${run.runId} (${run.label}) still at context ceiling after ` +
          `${resumes} resumes — reporting handoff as result`,
        );
        opResult = {
          ...opResult,
          response: `[stopped at context ceiling after ${resumes} auto-resumes — this is a handoff, not a final report]\n\n${opResult.response}`,
        };
      }

      const result = opResult.response;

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

      // Iteration budget exhausted mid-task: pause instead of failing.
      // The session is kept intact so the parent agent (not the human) can
      // decide whether to continue via send(). Mirrors the "Continue?" prompt
      // the main runtime shows the user, routed to the parent instead.
      if (err instanceof IterationLimitError) {
        run.status = 'paused';
        run.pausedReason = `Iteration budget (${err.iterationBudget}) reached mid-task`;
        run.result = err.lastContent || undefined;
        console.warn(`[${SOURCE}] sub-agent ${run.runId} (${run.label}) paused: ${run.pausedReason}`);
        this.announceToParent(run);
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
   * Announce a finished sub-agent to its parent.
   *
   * Default: wake the parent agent (executor operation in the parent session)
   * so it reviews the result. Falls back to a raw channel post, then to
   * silent session injection. See AnnounceMode.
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
      case 'paused':
        icon = '⏸️';
        content =
          `Sub-agent "${run.label}" paused — ${run.pausedReason}. Session kept.\n` +
          `Resume with subagent_send(target="${run.runId}", message="Continue where you left off.") ` +
          `or subagent_kill to stop.\n\nLast output:\n${run.result ?? '(none)'}`;
        break;
      case 'failed':
        icon = '❌';
        content = `Sub-agent "${run.label}" failed\n${run.error ?? 'Unknown error'}`;
        break;
      default:
        // 'killed' and 'running' should not reach here
        return;
    }

    const mode = announceMode();

    // Primary path: wake the parent agent with a real turn so it can review
    // the result before anything reaches the human. Falls back to the raw
    // channel post if the parent can't be woken (no executor, no session).
    if (mode !== 'post' && this.tryWakeParent(run, content, icon)) {
      if (mode === 'both') await this.postToChannel(run, content, icon);
      return;
    }
    await this.postToChannel(run, content, icon);
  }

  /**
   * Submit the completion into the parent session as an operation, so the
   * parent agent actually runs inference on it (same path the scheduler's
   * systemEvent jobs use). Fire-and-forget: the sub-agent lifecycle must not
   * block on the parent's turn. Returns false if waking isn't possible, in
   * which case the caller falls back to the raw channel post.
   */
  private tryWakeParent(run: SubAgentRun, content: string, icon: string): boolean {
    if (!this.executor) return false;
    let hasSession = false;
    try {
      hasSession = this.sessionManager.getHistory(run.parentSessionKey).length > 0;
    } catch { hasSession = false; }
    if (!hasSession) return false;

    const parsed = parseSessionKey(run.parentSessionKey);
    const delivery = parsed.channel && parsed.target
      ? { mode: 'channel' as const, channel: parsed.channel, target: parsed.target }
      : { mode: 'none' as const };

    const message =
      `[sub-agent ${run.status}] ${icon} ${content}\n\n` +
      `(runId ${run.runId}, session ${run.sessionKey}. This is an automatic completion ` +
      `notice; the human has not seen the raw result. Review it and report — ` +
      `reply HEARTBEAT_OK only if nothing needs saying.)`;

    this.executor.submit({
      source: 'subagent',
      label: `subagent-announce:${run.label}`,
      session: { mode: 'existing', key: run.parentSessionKey },
      message,
      priority: OperationPriority.SUBAGENT_SPAWN,
      delivery,
      streaming: false,
      cleanup: { mode: 'keep' },
      metadata: { subagentRunId: run.runId, subagentAnnounce: true },
    }).then(
      (res) => {
        if (res.status !== 'complete') {
          console.warn(`[${SOURCE}] parent wake for ${run.runId} ended '${res.status}' — posting raw result`);
          return this.postToChannel(run, content, icon);
        }
      },
      (err) => {
        console.warn(`[${SOURCE}] parent wake for ${run.runId} failed — posting raw result:`, err);
        return this.postToChannel(run, content, icon);
      },
    ).catch(() => { /* postToChannel already falls back internally */ });

    console.log(`[${SOURCE}] waking parent ${run.parentSessionKey} with sub-agent ${run.runId} result`);
    return true;
  }

  /** Legacy path: post the raw result to the parent's channel (does not wake the agent). */
  private async postToChannel(run: SubAgentRun, content: string, icon: string): Promise<void> {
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
