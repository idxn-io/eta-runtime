/**
 * src/tools/study-tools.ts
 *
 * Study mode tools — agent-controlled inference configuration switching.
 *
 * These tools allow the agent to self-escalate to higher capability modes
 * (better models, extended thinking) when facing complex problems, with
 * automatic lease-based decay back to base configuration.
 *
 * Tools:
 * - study_start: Enter a higher thinking mode with reason logging
 * - study_stop: Exit study mode early, return to base config
 *
 * The agent is accountable for when it escalates — the reason parameter
 * forces articulation and enables audit/review of escalation patterns.
 */

import type { SessionOverrideManager } from '../sessions/session-overrides.js';
import type { ModePreset } from '../sessions/session-overrides.js';
import type { AgentConfig } from '../runtime/types.js';

// Schema-only tool definition (no handler — these tools are handled specially by the inference loop)
interface ToolSchema {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

const SOURCE = 'study-tools';

// ─── Tool Definitions ─────────────────────────────────────────────────────────

export const studyStartDefinition: ToolSchema = {
  name: 'study_start',
  description: `Enter study mode for focused reasoning. Increases thinking budget and optionally switches to a more capable model. Call when facing complex problems requiring deep analysis, multi-step reasoning, or careful consideration.

Study mode is leased — it automatically expires after the specified number of turns (default: 5) and returns to base configuration. This prevents runaway costs from forgotten mode switches.

Available modes (if configured):
- think: Same model, adds thinking budget
- deep: Better model + moderate thinking
- research: Better model + high thinking budget
- max: Best model + maximum thinking

The reason parameter is logged for audit — be specific about why escalation is needed.`,
  parameters: {
    type: 'object',
    properties: {
      mode: {
        type: 'string',
        description: 'Mode preset name (think/deep/research/max) or omit for "deep"',
      },
      turns: {
        type: 'number',
        description: 'How many turns to maintain study mode. Default: 5',
      },
      reason: {
        type: 'string',
        description: 'Why entering study mode — be specific (logged for review)',
      },
    },
    required: ['reason'],
  },
};

export const studyStopDefinition: ToolSchema = {
  name: 'study_stop',
  description: `Exit study mode early, returning to base configuration.

Call when:
- The complex problem has been resolved
- Study mode is no longer needed for the current task
- You want to conserve resources for the rest of the conversation

The reason parameter is logged for audit.`,
  parameters: {
    type: 'object',
    properties: {
      reason: {
        type: 'string',
        description: 'Why exiting study mode early (logged for review)',
      },
    },
    required: ['reason'],
  },
};

// ─── Tool Factory ─────────────────────────────────────────────────────────────

export interface StudyToolsContext {
  overrideManager: SessionOverrideManager;
  config: AgentConfig;
  logThinking?: (sessionKey: string, thinking: string, reason: string) => Promise<void>;
}

/**
 * Create study mode tool handlers.
 * Returns a map of tool name → handler function.
 */
export function createStudyTools(ctx: StudyToolsContext): Map<string, (sessionKey: string, args: Record<string, unknown>) => Promise<string>> {
  const handlers = new Map<string, (sessionKey: string, args: Record<string, unknown>) => Promise<string>>();

  handlers.set('study_start', async (sessionKey, args) => {
    const mode = (args.mode as string) ?? 'deep';
    const turns = (args.turns as number) ?? 5;
    const reason = args.reason as string;

    if (!reason || reason.trim().length === 0) {
      return 'Error: reason is required. Explain why study mode is needed.';
    }

    // Get mode preset from config
    const modes = ctx.config.modes ?? {};
    const preset = modes[mode];

    if (!preset) {
      const available = Object.keys(modes).join(', ') || 'none configured';
      return `Error: Unknown mode "${mode}". Available modes: ${available}`;
    }

    // Check if already in study mode
    if (ctx.overrideManager.hasOverride(sessionKey)) {
      const existing = ctx.overrideManager.getOverride(sessionKey);
      const leaseInfo = ctx.overrideManager.getLeaseInfo(sessionKey);
      return `Already in study mode. Current: model=${existing?.config.model ?? 'base'}, ` +
        `thinking=${existing?.config.thinking?.budgetTokens ?? 0}, ` +
        `lease=${leaseInfo?.remaining ?? 'unknown'}. ` +
        `Use study_stop first to switch modes.`;
    }

    // Apply the mode
    ctx.overrideManager.applyMode(
      sessionKey,
      preset,
      { type: 'turns', remaining: turns },
      reason,
    );

    // Log the escalation
    console.log(
      `[${SOURCE}] study_start: session=${sessionKey}, mode=${mode}, turns=${turns}, reason="${reason}"`,
    );

    // Log to thinking file if logger is available
    if (ctx.logThinking) {
      await ctx.logThinking(
        sessionKey,
        `[STUDY MODE STARTED]\nMode: ${mode}\nTurns: ${turns}\nReason: ${reason}`,
        'study_start',
      );
    }

    return `Study mode activated: ${mode}\n` +
      `- Model: ${preset.model}\n` +
      `- Thinking: ${preset.thinking > 0 ? `${preset.thinking} tokens` : 'disabled'}\n` +
      `- Max output: ${preset.maxTokens} tokens\n` +
      `- Lease: ${turns} turns\n\n` +
      `Mode will automatically expire after ${turns} inference turns.`;
  });

  handlers.set('study_stop', async (sessionKey, args) => {
    const reason = args.reason as string;

    if (!reason || reason.trim().length === 0) {
      return 'Error: reason is required. Explain why exiting study mode.';
    }

    // Check if in study mode
    if (!ctx.overrideManager.hasOverride(sessionKey)) {
      return 'Not currently in study mode. Nothing to stop.';
    }

    const existing = ctx.overrideManager.getOverride(sessionKey);
    const leaseInfo = ctx.overrideManager.getLeaseInfo(sessionKey);

    // Clear the override
    ctx.overrideManager.clearOverride(sessionKey, 'manual');

    // Log the exit
    console.log(
      `[${SOURCE}] study_stop: session=${sessionKey}, was=${existing?.config.model ?? 'unknown'}, ` +
      `remaining=${leaseInfo?.remaining ?? 'unknown'}, reason="${reason}"`,
    );

    // Log to thinking file if logger is available
    if (ctx.logThinking) {
      await ctx.logThinking(
        sessionKey,
        `[STUDY MODE STOPPED]\nWas: ${existing?.config.model ?? 'unknown'}\n` +
        `Remaining: ${leaseInfo?.remaining ?? 'unknown'}\nReason: ${reason}`,
        'study_stop',
      );
    }

    return `Study mode deactivated. Returned to base configuration.\n` +
      `Was: model=${existing?.config.model ?? 'unknown'}, ` +
      `thinking=${existing?.config.thinking?.budgetTokens ?? 0}\n` +
      `Remaining lease was: ${leaseInfo?.remaining ?? 'unknown'}`;
  });

  return handlers;
}

/**
 * Get the tool schemas for registration.
 */
export function getStudyToolSchemas(): ToolSchema[] {
  return [studyStartDefinition, studyStopDefinition];
}
