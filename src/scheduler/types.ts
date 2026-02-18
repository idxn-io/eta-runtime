/**
 * src/scheduler/types.ts
 *
 * Type system for the M7 scheduler — cron jobs, one-shot timers, heartbeats.
 *
 * Design notes:
 * - All times stored as Unix ms timestamps for consistency with the rest of the codebase
 * - ScheduleConfig is a discriminated union — each kind has different fields
 * - JobPayload is a discriminated union — systemEvent injects text, agentTurn runs inference
 * - No SQLite; persistence is via JSON file (definitions) + JSONL (run history)
 */

// ─── Schedule Config ──────────────────────────────────────────────────────────

/**
 * How to schedule a job.
 *
 * cron  — Standard 5-field cron expression (minute hour dom month dow).
 *          Optional timezone (default: America/New_York).
 * every — Recurring interval in ms. anchorMs pins the "start" of the interval.
 * at    — One-shot ISO timestamp. Job fires once, then auto-disables.
 */
export type ScheduleConfig =
  | { kind: 'cron'; expr: string; tz?: string }
  | { kind: 'every'; everyMs: number; anchorMs?: number }
  | { kind: 'at'; at: string };

// ─── Job Payload ──────────────────────────────────────────────────────────────

/**
 * What to do when a job fires.
 *
 * systemEvent — Inject text directly into an existing session (no new inference loop).
 *               Used for heartbeats and notifications.
 * agentTurn   — Create an isolated session, inject message, run inference loop.
 *               Used for autonomous tasks that produce a result.
 */
export type JobPayload =
  | { kind: 'systemEvent'; text: string }
  | { kind: 'agentTurn'; message: string; model?: string; timeoutSeconds?: number };

// ─── Delivery Config ──────────────────────────────────────────────────────────

/**
 * How to deliver the result of a completed agentTurn job.
 *
 * none     — Don't send the result anywhere. Silent execution.
 * announce — Emit a MessageSendEvent to the configured channel/user.
 */
export interface DeliveryConfig {
  mode: 'none' | 'announce';
  /** Channel identifier, e.g. "telegram" */
  channel?: string;
  /** Target user ID for the channel */
  to?: string;
}

// ─── Job Definition ───────────────────────────────────────────────────────────

/**
 * A persisted cron job definition.
 *
 * sessionTarget controls where execution happens:
 *   main     — Inject into the main session (for systemEvent payloads)
 *   isolated — Create a dedicated session (for agentTurn payloads)
 */
export interface CronJobDefinition {
  id: string;
  name: string;
  schedule: ScheduleConfig;
  payload: JobPayload;
  delivery: DeliveryConfig;
  /** Session context for execution */
  sessionTarget: 'main' | 'isolated';
  /** Whether the scheduler should fire this job */
  enabled: boolean;
  /** Unix ms when the job was created */
  createdAt: number;
  /** Unix ms when the job last ran (undefined = never run) */
  lastRunAt?: number;
  /** Unix ms when the job is next due to run */
  nextRunAt?: number;
  /**
   * Main session key used when sessionTarget === 'main'.
   * Scheduler needs this to inject into the correct session.
   * If undefined, falls back to scheduler's configured mainSessionKey.
   */
  mainSessionKey?: string;
}

// ─── Job Run ──────────────────────────────────────────────────────────────────

/**
 * A single execution record for a job.
 * Run history is stored in per-job JSONL files (append-only).
 */
export interface JobRun {
  id: string;
  jobId: string;
  startedAt: number;
  completedAt?: number;
  status: 'running' | 'success' | 'failed' | 'timeout';
  result?: string;
  tokensUsed?: number;
  error?: string;
}

// ─── Scheduler Config ─────────────────────────────────────────────────────────

/**
 * Configuration for the Scheduler, loaded from the agent config JSON.
 * Added to AgentConfig in runtime/types.ts.
 */
export interface SchedulerConfig {
  /** Directory where jobs.json and runs/ live */
  schedulerDir: string;
  /** How often to check for due jobs, in ms. Default: 15000 */
  tickIntervalMs?: number;
  /** Default job execution timeout in seconds. Default: 300 */
  defaultTimeoutSeconds?: number;
  /** Heartbeat interval in ms. Default: 1800000 (30 min) */
  heartbeatIntervalMs?: number;
  /** Heartbeat prompt text injected into the main session */
  heartbeatPrompt?: string;
  /** Main session key to use for systemEvent jobs. e.g. "main:telegram:12345" */
  mainSessionKey?: string;
}
