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
 *   kill() sets a flag in `cancelledRuns`. InferenceLoop checks `isCancelled()`
 *   at the start of each iteration (between tool calls) and exits early.
 *
 * Announcement:
 *   On completion (any terminal status), a user-role message is injected into
 *   the parent session so the main agent sees the result on its next inference turn.
 */

import { randomUUID } from 'node:crypto';
import type { EventBus } from '../core/event-bus.js';
import type { ModelRouter } from '../providers/index.js';
import type { SessionManager } from '../sessions/index.js';
import type { ToolRegistry } from '../tools/index.js';
import { InferenceLoop } from '../tools/index.js';
import type { ContextBuilder } from '../runtime/context-builder.js';
import type { AgentConfig } from '../runtime/types.js';
import type { SubAgentConfig, SubAgentRun } from './types.js';
import type { ChannelActions } from '../channels/types.js';

// ─── Constants ────────────────────────────────────────────────────────────────

/** Maximum number of simultaneously running sub-agents */
const MAX_CONCURRENT = 10;

/** Default timeout for spawn() in seconds */
const DEFAULT_TIMEOUT_SECONDS = 600;

const SOURCE = 'sub-agent-manager';

// ─── SubAgentManager ──────────────────────────────────────────────────────────

export class SubAgentManager {
  /** All runs — keyed by runId */
  private readonly runs = new Map<string, SubAgentRun>();

  /**
   * Set of runIds that have been kill()ed.
   * InferenceLoop checks isCancelled() between tool-call iterations.
   */
  private readonly cancelledRuns = new Set<string>();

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

    // Fire-and-forget — errors are caught inside runAgent()
    void this.runAgent(run, config);

    return { runId, sessionKey };
  }

  // ─── send() ─────────────────────────────────────────────────────────────────

  /**
   * Send a correction message into a running sub-agent's session and wait
   * for the sub-agent's response.
   *
   * Blocks until the sub-agent produces its next assistant message or
   * until timeoutSeconds elapses.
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

    // Run one inference turn (no streaming — keep send() simple)
    const loop = new InferenceLoop();
    const isCancelled = () => this.cancelledRuns.has(run.runId);

    // Progress detection: reset iteration budget when subagent reports to parent
    const onProgress = (toolName: string, args: any): boolean => {
      // Detect message tool calls to parent session (progress reporting)
      if (toolName === 'message' && args.action === 'send' && args.target) {
        // Check if target matches parent session user ID or session key
        const parentUser = run.parentSessionKey.split(':').pop();
        if (args.target === parentUser || args.target === run.parentSessionKey) {
          return true; // This is progress - reset iteration budget
        }
      }
      return false; // Not progress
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
   * Sets a cancellation flag that InferenceLoop checks between tool calls.
   * Immediately updates run status to 'killed'.
   *
   * @param target  runId or sessionKey of the run to kill.
   * @returns       true if a running sub-agent was killed, false otherwise.
   */
  kill(target: string): boolean {
    const run = this.get(target);
    if (!run) return false;
    if (run.status !== 'running') return false;

    this.cancelledRuns.add(run.runId);
    run.status = 'killed';
    run.endedAt = Date.now();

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

  // ─── Private: runAgent ───────────────────────────────────────────────────────

  /**
   * Execute the sub-agent's inference loop.
   * Called fire-and-forget from spawn(). All errors are caught and turned into
   * terminal run states — they never propagate to the caller.
   */
  private async runAgent(run: SubAgentRun, config: SubAgentConfig): Promise<void> {
    const timeoutMs =
      (config.timeoutSeconds ?? DEFAULT_TIMEOUT_SECONDS) > 0
        ? (config.timeoutSeconds ?? DEFAULT_TIMEOUT_SECONDS) * 1000
        : 0;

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

      // ── 4. Run inference loop with optional timeout ────────────────────────
      const loop = new InferenceLoop();
      const isCancelled = () => this.cancelledRuns.has(run.runId);

      // Context ceiling for subagents — same hard threshold as main agent
      const spawnHardThreshold = Math.min(this.agentConfig.compactionThreshold + 0.1, 0.95);
      const spawnContextCeiling: import('../tools/inference-loop.js').ContextCeilingOptions = {
        ceiling: Math.floor(this.agentConfig.contextWindow * spawnHardThreshold),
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
        false, // no streaming for sub-agents (output goes to session, not a channel)
        isCancelled,
        undefined, // systemPromptTiers
        undefined, // onProgress
        spawnContextCeiling,
      );

      let result: string;
      if (timeoutMs > 0) {
        const timeoutPromise = new Promise<never>((_, reject) =>
          setTimeout(
            () => reject(new Error('__subagent_timeout__')),
            timeoutMs,
          ),
        );
        result = await Promise.race([inferencePromise, timeoutPromise]);
      } else {
        result = await inferencePromise;
      }

      // ── 5. Handle cancellation that occurred mid-loop ──────────────────────
      // If the loop exited early due to cancellation, run.status is already 'killed'
      if (this.cancelledRuns.has(run.runId)) {
        // Status already set by kill() — don't override
        run.endedAt = run.endedAt ?? Date.now();
        // No announcement for killed runs (kill() is intentional, not a failure)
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
        // Already killed — status set by kill()
        run.endedAt = run.endedAt ?? Date.now();
        return;
      }

      if (errMsg === '__subagent_timeout__') {
        run.status = 'timeout';
        run.error = `Timed out after ${(config.timeoutSeconds ?? DEFAULT_TIMEOUT_SECONDS)}s`;
      } else {
        run.status = 'failed';
        run.error = errMsg;
      }

      run.endedAt = Date.now();
      console.error(
        `[${SOURCE}] sub-agent ${run.runId} (${run.label}) ${run.status}: ${run.error}`,
      );

      this.announceToParent(run);
    } finally {
      // ── 7. Optional cleanup ────────────────────────────────────────────────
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
   * Send a completion message to the parent session via the appropriate channel.
   * This uses the message tool to send via channel plugins (Telegram, browser, etc.)
   * rather than directly injecting into session history.
   * 
   * The message includes metadata to identify it as subagent-sourced and allow
   * channel-specific styling/filtering.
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
      // Parse parent session key to extract channel and target
      // Format: "main:<channel>:<userId>" or "agent:main:<channel>:<userId>"
      const sessionParts = run.parentSessionKey.split(':');
      let channel: string;
      let target: string;

      if (sessionParts.length >= 3) {
        // Handle both "main:telegram:123" and "agent:main:telegram:123" formats
        const channelIndex = sessionParts.length === 3 ? 1 : 2;
        const targetIndex = sessionParts.length === 3 ? 2 : 3;
        
        channel = sessionParts[channelIndex];
        target = sessionParts[targetIndex];
      } else {
        console.error(
          `[${SOURCE}] invalid parent session key format: ${run.parentSessionKey}`,
        );
        return;
      }

      // Get channel actions
      const channelActions = this.getChannelActions(channel);
      if (!channelActions) {
        console.warn(
          `[${SOURCE}] channel '${channel}' not available, falling back to session injection`,
        );
        this.fallbackToSessionInjection(run, content, icon);
        return;
      }

      // Send via channel
      const fullMessage = `${icon} ${content}`;
      await channelActions.send(target, fullMessage, { 
        silent: true // Don't send notification sound for subagent completions
      });

      console.log(
        `[${SOURCE}] announced sub-agent ${run.runId} result via channel ${channel} to ${target}`,
      );
    } catch (err) {
      // Non-fatal — if channel send fails, fall back to session injection
      console.warn(
        `[${SOURCE}] failed to announce via channel, falling back to session injection:`,
        err,
      );
      const fullContent = content.includes('✅') || content.includes('❌') || content.includes('⏰') 
        ? content 
        : `[Sub-agent "${run.label}"] ${content}`;
      this.fallbackToSessionInjection(run, fullContent);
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
