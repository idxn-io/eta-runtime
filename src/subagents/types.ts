/**
 * src/subagents/types.ts
 *
 * Type definitions for M11 — Sub-Agent Spawning.
 *
 * SubAgentConfig describes everything needed to spawn an isolated inference
 * session that runs a specific task and reports results back to a parent session.
 *
 * SubAgentRun is the live + historical record of a spawned sub-agent.
 */

// ─── SubAgentConfig ───────────────────────────────────────────────────────────

export interface SubAgentConfig {
  /** Human-readable label shown in announcements */
  label: string;

  /** Task description — becomes the first user message in the sub-agent's session */
  task: string;

  /** Model override (alias or full id). Undefined = use agent default */
  model?: string;

  /**
   * Maximum runtime in seconds. 0 = no timeout. Default: 600 (10 min).
   * Timeout causes status='timeout' and announces failure to parent.
   */
  timeoutSeconds?: number;

  /** Parent session key — sub-agent announces results back to this session */
  parentSessionKey: string;

  /**
   * Cleanup policy after completion.
   * 'keep'   — leave session history on disk (default, enables subagent_history)
   * 'delete' — archive/remove session after run completes
   */
  cleanup?: 'keep' | 'delete';

  /**
   * When true, the sub-agent runs with NO tools — pure text inference only.
   * Used for security-sensitive tasks (e.g., skill review) where the sub-agent
   * must not be able to execute anything, even if prompted to do so.
   *
   * This is a structural guarantee, not a prompt-level instruction.
   */
  noTools?: boolean;
}

// ─── SubAgentRun ──────────────────────────────────────────────────────────────

export interface SubAgentRun {
  /** Unique run identifier (UUID) */
  runId: string;

  /** Session key for this sub-agent's conversation: "subagent:<runId>" */
  sessionKey: string;

  /** Human-readable label */
  label: string;

  /** Original task prompt */
  task: string;

  /** Resolved model id (after alias expansion from agentConfig.model if unspecified) */
  model: string;

  /** Lifecycle state */
  status: 'running' | 'paused' | 'done' | 'failed' | 'killed' | 'timeout';

  /** Unix epoch ms when spawn() was called */
  startedAt: number;

  /** Unix epoch ms when the run finished (any terminal status) */
  endedAt?: number;

  /** Last assistant message from the sub-agent (populated on status='done') */
  result?: string;

  /**
   * Set when status='paused': the run hit its iteration budget mid-task.
   * The session is kept; the parent resumes it with send() (subagent_send).
   */
  pausedReason?: string;
  /** Number of automatic resumes after context-ceiling summaries (if any) */
  ceilingResumes?: number;

  /** Error description (populated on status='failed' | 'timeout') */
  error?: string;

  /** Session key of the parent that spawned this run */
  parentSessionKey: string;
}
