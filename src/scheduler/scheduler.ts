/**
 * src/scheduler/scheduler.ts
 *
 * Scheduler — the autonomous execution engine for Eta.
 *
 * The scheduler makes the agent autonomous: cron jobs, heartbeats, and one-shot
 * timers all flow through here. It checks for due jobs every 15 seconds (configurable)
 * and executes them according to their payload type.
 *
 * Execution modes:
 *   systemEvent  — Inject text into an existing main session via the Operation
 *                  Executor. Gets full context: tiered system prompts, compaction,
 *                  repair, context ceiling — same quality as a channel message.
 *   agentTurn    — Submit an isolated operation via the executor. The executor
 *                  handles session creation, system prompt, and full inference lifecycle.
 *
 * Design:
 * - setInterval tick loop — no external scheduler dependency
 * - Jobs are executed sequentially within a tick (no parallel runs of the same job)
 * - Scheduler survives individual job failures (catch-log-continue)
 * - One-shot (kind: 'at') jobs are auto-disabled after firing
 * - SchedulerFiredEvent is emitted at the start of each job execution
 * - forceRun() allows manual triggering regardless of schedule
 *
 * Phase 2 migration: inference runs through OperationExecutor instead of
 * direct InferenceLoop instantiation. The executor owns context setup,
 * compaction, repair, and the inference loop. The scheduler just creates
 * operation descriptors and submits them.
 */

import { randomUUID } from 'node:crypto';
import type { EventBus } from '../core/event-bus.js';
import { SchedulerFiredEvent, MessageSendEvent } from '../core/event-types.js';
import type { SessionManager } from '../sessions/index.js';
import type { ContextBuilder } from '../runtime/context-builder.js';
import type { AgentConfig } from '../runtime/types.js';
import type { OperationExecutor } from '../operations/index.js';
import { OperationPriority } from '../operations/index.js';
import { JobStore } from './job-store.js';
import type { CronJobDefinition, JobRun, SchedulerConfig } from './types.js';
import { nextOccurrence } from './schedule-parser.js';

const SOURCE = 'scheduler';
const DEFAULT_TICK_MS = 15_000;
const DEFAULT_TIMEOUT_S = 300;
const DEFAULT_TZ = 'America/New_York';

// ─── Scheduler ────────────────────────────────────────────────────────────────

export class Scheduler {
  private tickTimer: ReturnType<typeof setInterval> | null = null;
  /** Set of jobIds currently executing — prevents overlapping runs */
  private readonly running = new Set<string>();

  constructor(
    private readonly store: JobStore,
    private readonly bus: EventBus,
    private readonly sessionManager: SessionManager,
    private readonly contextBuilder: ContextBuilder,
    private readonly agentConfig: AgentConfig,
    private readonly config: SchedulerConfig,
    private readonly executor: OperationExecutor,
  ) {}

  // ─── Lifecycle ─────────────────────────────────────────────────────────────

  /**
   * Start the scheduler tick loop.
   * Initialises nextRunAt for jobs that don't have it yet, then starts ticking.
   */
  start(): void {
    if (this.tickTimer !== null) return; // already running

    // Initialise nextRunAt for jobs that don't have one
    this.initNextRunAt();

    const intervalMs = this.config.tickIntervalMs ?? DEFAULT_TICK_MS;
    this.tickTimer = setInterval(() => {
      void this.tick();
    }, intervalMs);

    // Run once immediately on start so the agent isn't idle for the first interval
    void this.tick();

    console.log(`[${SOURCE}] started (tick every ${intervalMs}ms)`);
  }

  /**
   * Stop the scheduler and cancel the tick loop.
   * Does not cancel in-flight jobs — they run to completion.
   */
  stop(): void {
    if (this.tickTimer !== null) {
      clearInterval(this.tickTimer);
      this.tickTimer = null;
    }
    console.log(`[${SOURCE}] stopped`);
  }

  /**
   * Force-run a job immediately regardless of its schedule.
   * Useful for testing and the `cron_run` tool.
   */
  async forceRun(jobId: string): Promise<JobRun> {
    const job = this.store.get(jobId);
    if (job === undefined) {
      throw new Error(`Scheduler: job '${jobId}' not found`);
    }
    return this.executeJob(job);
  }

  // ─── Tick Loop ─────────────────────────────────────────────────────────────

  private async tick(): Promise<void> {
    // Jobs added at runtime (cron_add, external edits to jobs.json) arrive
    // without nextRunAt. Resolve them every tick, not just at start(),
    // otherwise they are silently skipped forever. Cheap: skips jobs that
    // already have nextRunAt.
    this.initNextRunAt();

    const now = Date.now();
    // Read fresh from disk each tick — allows external mutation of jobs.json
    const jobs = this.store.list(/* includeDisabled= */ false);

    for (const job of jobs) {
      // Skip if not yet due
      if (job.nextRunAt === undefined || job.nextRunAt > now) continue;
      // Skip if already executing (don't overlap runs of same job)
      if (this.running.has(job.id)) continue;

      // Fire asynchronously — don't await (tick continues to next job)
      this.running.add(job.id);
      this.executeJob(job)
        .catch((err) => {
          console.error(`[${SOURCE}] unhandled error in job '${job.id}':`, err);
        })
        .finally(() => {
          this.running.delete(job.id);
        });
    }
  }

  // ─── Job Execution ─────────────────────────────────────────────────────────

  private async executeJob(job: CronJobDefinition): Promise<JobRun> {
    const runId = randomUUID();
    const run: JobRun = {
      id: runId,
      jobId: job.id,
      startedAt: Date.now(),
      status: 'running',
    };

    // Persist run start
    this.store.addRun(run);

    // Emit SchedulerFiredEvent (observability)
    this.bus.emitSync(
      new SchedulerFiredEvent(job.id, JSON.stringify(job.payload), SOURCE),
    );

    console.log(`[${SOURCE}] firing job '${job.name}' (${job.id}), run=${runId}`);

    // Calculate next run time BEFORE executing (so the job isn't skipped on long runs)
    const nextRun = this.calculateNextRun(job);
    this.store.update(job.id, {
      lastRunAt: run.startedAt,
      nextRunAt: nextRun ?? undefined,
      // Disable one-shot jobs after firing
      enabled: job.schedule.kind === 'at' ? false : job.enabled,
    });

    // Execute with timeout
    const timeoutSeconds =
      job.payload.kind === 'agentTurn'
        ? (job.payload.timeoutSeconds ?? this.config.defaultTimeoutSeconds ?? DEFAULT_TIMEOUT_S)
        : (this.config.defaultTimeoutSeconds ?? DEFAULT_TIMEOUT_S);

    try {
      const result = await this.withTimeout(
        this.runPayload(job, runId),
        timeoutSeconds * 1000,
      );

      const completed: Partial<JobRun> = {
        completedAt: Date.now(),
        status: 'success',
        result: result.text,
        tokensUsed: result.tokensUsed,
      };
      this.store.updateRun(runId, completed);

      // Deliver result if configured
      if (result.text && job.delivery.mode === 'announce') {
        this.deliverResult(job, result.text);
      }

      console.log(`[${SOURCE}] job '${job.id}' completed (run=${runId})`);
      return { ...run, ...completed } as JobRun;
    } catch (err) {
      const isTimeout = err instanceof TimeoutError;
      const errorMsg = err instanceof Error ? err.message : String(err);

      const completed: Partial<JobRun> = {
        completedAt: Date.now(),
        status: isTimeout ? 'timeout' : 'failed',
        error: errorMsg,
      };
      this.store.updateRun(runId, completed);

      console.error(`[${SOURCE}] job '${job.id}' ${completed.status} (run=${runId}):`, errorMsg);
      return { ...run, ...completed } as JobRun;
    }
  }

  // ─── Payload Execution ─────────────────────────────────────────────────────

  /**
   * Execute the job payload and return the result text (if any).
   */
  private async runPayload(
    job: CronJobDefinition,
    runId: string,
  ): Promise<{ text: string; tokensUsed?: number }> {
    const { payload } = job;

    if (payload.kind === 'systemEvent') {
      return this.runSystemEvent(job, payload.text);
    }

    if (payload.kind === 'agentTurn') {
      return this.runAgentTurn(job, payload, runId);
    }

    // TypeScript exhaustiveness — should never reach here
    const _exhaustive: never = payload;
    throw new Error(`Unknown payload kind: ${String((_exhaustive as { kind: string }).kind)}`);
  }

  /**
   * systemEvent — inject text into the main session via the Operation Executor.
   *
   * Pre-flight: ensures the main session exists and has a system prompt.
   * This is necessary because the executor's 'existing' mode correctly errors
   * if the session doesn't exist, but systemEvent jobs may fire before any
   * user message has created the session.
   *
   * The executor handles: tiered system prompts, overhead measurement,
   * compaction, repair, context ceiling, and the inference loop.
   */
  private async runSystemEvent(
    job: CronJobDefinition,
    text: string,
  ): Promise<{ text: string }> {
    const mainSessionKey = job.mainSessionKey ?? this.config.mainSessionKey;
    if (!mainSessionKey) {
      console.warn(
        `[${SOURCE}] systemEvent job '${job.id}' has no mainSessionKey — skipping inference`,
      );
      return { text: '' };
    }

    // Pre-flight: ensure session exists with system prompt.
    // The executor's 'existing' mode requires the session to already exist.
    const session = this.sessionManager.getOrCreate(mainSessionKey, this.agentConfig.id);
    if (session.messages.length === 0) {
      const systemPrompt = await this.contextBuilder.buildSystemPrompt(
        mainSessionKey,
        'scheduler',
        this.sessionManager,
      );
      this.sessionManager.addMessage(mainSessionKey, {
        role: 'system',
        content: systemPrompt,
      });
    }

    // Submit to executor — it handles everything from here
    const result = await this.executor.submit({
      source: 'scheduler',
      label: `systemEvent:${job.name}`,
      session: { mode: 'existing', key: mainSessionKey },
      message: text,
      priority: OperationPriority.HEARTBEAT,
      delivery: { mode: 'none' }, // scheduler handles delivery itself
      streaming: false,
      cleanup: { mode: 'keep' }, // main session persists
    });

    return { text: result.response };
  }

  /**
   * agentTurn — submit an isolated operation via the executor.
   *
   * The executor handles: session creation, system prompt injection,
   * tiered prompts, overhead measurement, compaction, repair,
   * context ceiling, and the inference loop.
   */
  private async runAgentTurn(
    job: CronJobDefinition,
    payload: { kind: 'agentTurn'; message: string; model?: string; timeoutSeconds?: number },
    _runId: string,
  ): Promise<{ text: string; tokensUsed?: number }> {
    const model = payload.model ?? this.agentConfig.model;

    const result = await this.executor.submit({
      source: 'scheduler',
      label: `agentTurn:${job.name}`,
      session: { mode: 'isolated', prefix: `cron:${job.id}` },
      message: payload.message,
      model,
      priority: OperationPriority.SCHEDULED,
      delivery: { mode: 'none' }, // scheduler handles delivery itself
      streaming: false,
      cleanup: { mode: 'ttl', minutes: 5 }, // isolated sessions expire
      timeoutSeconds: payload.timeoutSeconds,
    });

    return { text: result.response };
  }

  // ─── Delivery ──────────────────────────────────────────────────────────────

  private deliverResult(job: CronJobDefinition, text: string): void {
    const { delivery } = job;
    if (delivery.mode !== 'announce' || !delivery.channel || !delivery.to) return;

    // Include sessionKey so relay subscriptions can match this delivery
    const sessionKey = `${delivery.channel}:${delivery.to}`;
    this.bus.emitSync(
      new MessageSendEvent(
        delivery.channel,
        delivery.to,
        text,
        undefined,
        undefined,
        SOURCE,
        sessionKey,
      ),
    );
  }

  // ─── Schedule Resolution ───────────────────────────────────────────────────

  /**
   * Calculate the next run time for a job based on its schedule.
   * Returns null for one-shot jobs (they disable themselves after firing).
   */
  private calculateNextRun(job: CronJobDefinition): number | null {
    const now = Date.now();
    const { schedule } = job;

    if (schedule.kind === 'cron') {
      const tz = schedule.tz ?? DEFAULT_TZ;
      try {
        const next = nextOccurrence(schedule.expr, new Date(now), tz);
        return next.getTime();
      } catch (err) {
        console.error(`[${SOURCE}] failed to calculate next run for cron job '${job.id}':`, err);
        return null;
      }
    }

    if (schedule.kind === 'every') {
      return now + schedule.everyMs;
    }

    if (schedule.kind === 'at') {
      // One-shot — no next run
      return null;
    }

    // TypeScript exhaustiveness
    const _exhaustive: never = schedule;
    throw new Error(`Unknown schedule kind: ${String((_exhaustive as { kind: string }).kind)}`);
  }

  /**
   * Initialise nextRunAt for jobs that don't have it set.
   * Called once at scheduler start.
   */
  private initNextRunAt(): void {
    const jobs = this.store.list(true); // includeDisabled for full scan
    const now = Date.now();

    for (const job of jobs) {
      if (job.nextRunAt !== undefined) continue;

      if (job.schedule.kind === 'every') {
        const anchor = job.schedule.anchorMs ?? job.createdAt;
        // Find the next interval boundary after now
        const elapsed = now - anchor;
        const intervalsElapsed = Math.floor(elapsed / job.schedule.everyMs);
        const nextRun = anchor + (intervalsElapsed + 1) * job.schedule.everyMs;
        this.store.update(job.id, { nextRunAt: nextRun });
      } else if (job.schedule.kind === 'cron') {
        try {
          const tz = job.schedule.tz ?? DEFAULT_TZ;
          const next = nextOccurrence(job.schedule.expr, new Date(now - 1), tz);
          this.store.update(job.id, { nextRunAt: next.getTime() });
        } catch (err) {
          console.error(`[${SOURCE}] cannot resolve next run for job '${job.id}':`, err);
        }
      } else if (job.schedule.kind === 'at') {
        const at = new Date(job.schedule.at).getTime();
        if (at > now) {
          this.store.update(job.id, { nextRunAt: at });
        } else {
          // Already past — disable
          console.warn(
            `[${SOURCE}] one-shot job '${job.id}' is in the past — disabling`,
          );
          this.store.update(job.id, { enabled: false });
        }
      }
    }
  }

  // ─── Timeout Helper ────────────────────────────────────────────────────────

  private withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new TimeoutError(`Job execution timed out after ${ms}ms`));
      }, ms);

      promise.then(
        (result) => {
          clearTimeout(timer);
          resolve(result);
        },
        (err: unknown) => {
          clearTimeout(timer);
          reject(err);
        },
      );
    });
  }
}

// ─── TimeoutError ─────────────────────────────────────────────────────────────

class TimeoutError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TimeoutError';
  }
}
