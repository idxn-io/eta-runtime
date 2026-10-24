/**
 * src/tools/core/thinking.ts
 *
 * `thinking` tool — a semantic handle on adaptive thinking effort.
 *
 * Replaces the need to guess numeric token budgets by exposing effort levels
 * (low|medium|high|max) as the primary dial. Only works when the active alias
 * is configured with `thinking: 'adaptive'` — for budget-based (extended)
 * thinking, the dial has no meaning.
 *
 * Gate policy:
 *   - low/medium/high → applied immediately (soft gate: returns a notice
 *     the response can surface to the user as a courtesy).
 *   - max             → requires user approval. Tool sends a message with
 *     approve/deny buttons and awaits the callback. 5-minute timeout →
 *     auto-deny.
 *
 * The combination is a sliding scale: upshifts in the normal range are
 * frictionless; the "burn real money" gear feels slightly expensive to
 * invoke, which is the point. Forces the model to articulate *why* when
 * it matters.
 *
 * All invocations are appended to memory/thinking-log.md for calibration
 * review. If the model is calling max() 40× per day, the scaffold is
 * miscalibrated — surface it and fix.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import type { ToolDefinition, ToolResult } from '../types.js';
import type { SessionOverrideManager, ThinkingConfig } from '../../sessions/session-overrides.js';
import type { AgentConfig } from '../../runtime/types.js';
import type { EventBus } from '../../core/event-bus.js';
import { MessageSendEvent } from '../../core/event-types.js';

// ─── Types ────────────────────────────────────────────────────────────────────

type Effort = 'low' | 'medium' | 'high' | 'xhigh' | 'max';
const VALID_EFFORTS: readonly Effort[] = ['low', 'medium', 'high', 'xhigh', 'max'] as const;

interface PendingApproval {
  resolve: (approved: boolean) => void;
  /** Timeout handle so callbacks can clear it on resolution */
  timer: ReturnType<typeof setTimeout>;
  sessionKey: string;
  effort: Effort;
  turns: number;
  reason: string;
}

/** Module-level registry of pending max-approvals, keyed by token. */
const pendingApprovals = new Map<string, PendingApproval>();

/** Resolve a pending approval by token. Called by command-router on button click. */
export function resolveThinkingApproval(token: string, approved: boolean): boolean {
  const entry = pendingApprovals.get(token);
  if (!entry) return false;
  clearTimeout(entry.timer);
  pendingApprovals.delete(token);
  entry.resolve(approved);
  return true;
}

/** Get the workspace log path for thinking invocations. */
function getLogPath(workspaceDir: string): string {
  return path.join(workspaceDir, 'memory', 'thinking-log.md');
}

/**
 * Append a one-line audit entry. Creates memory/ and the file if needed.
 * Never throws — log failures are non-fatal to the tool.
 */
function appendLog(
  workspaceDir: string,
  fields: {
    sessionKey: string;
    effort: Effort;
    turns: number;
    reason: string;
    outcome: 'applied' | 'denied' | 'timeout' | 'rejected';
    rejectReason?: string;
  },
): void {
  try {
    const logPath = getLogPath(workspaceDir);
    fs.mkdirSync(path.dirname(logPath), { recursive: true });
    if (!fs.existsSync(logPath)) {
      fs.writeFileSync(
        logPath,
        '# Thinking Tool Invocation Log\n\n' +
          'Every call to the `thinking` tool is appended here. Review periodically\n' +
          'to calibrate effort levels and catch max-requests that are routine\n' +
          '(indicating the scaffold is miscalibrated, not that the task got harder).\n\n' +
          '| ISO Timestamp | Session | Effort | Turns | Outcome | Reason |\n' +
          '|---|---|---|---|---|---|\n',
        'utf-8',
      );
    }
    const ts = new Date().toISOString();
    const line =
      `| ${ts} ` +
      `| ${fields.sessionKey} ` +
      `| ${fields.effort} ` +
      `| ${fields.turns} ` +
      `| ${fields.outcome}${fields.rejectReason ? ` (${fields.rejectReason})` : ''} ` +
      `| ${fields.reason.replace(/\|/g, '\\|').replace(/\n/g, ' ')} |\n`;
    fs.appendFileSync(logPath, line, 'utf-8');
  } catch {
    /* non-fatal */
  }
}

/**
 * Look up whether the current session's effective alias/model supports
 * adaptive thinking (i.e. the tool is meaningful here).
 *
 * Resolution order:
 *   1. If a session override is active, use its model; else config.model.
 *   2. Find that in config.aliases; if the alias object declares
 *      `thinking: 'adaptive'`, return true. Otherwise false.
 *
 * Strings in the alias map (bare model ids) are not adaptive.
 */
function isAdaptiveForSession(
  sessionKey: string,
  overrideManager: SessionOverrideManager,
  config: AgentConfig,
): { adaptive: boolean; alias: string } {
  const override = overrideManager.getOverride(sessionKey);
  const alias = override?.config.model ?? config.model;
  const aliases = config.aliases ?? {};
  const entry = aliases[alias];
  if (entry && typeof entry === 'object' && entry.thinking === 'adaptive') {
    return { adaptive: true, alias };
  }
  return { adaptive: false, alias };
}

/** Build the thinking ThinkingConfig that should be applied for a given effort. */
function thinkingFor(effort: Effort): ThinkingConfig {
  return {
    enabled: true,
    budgetTokens: 0, // irrelevant in adaptive mode
    mode: 'adaptive',
    effort,
  };
}

// ─── Factory ──────────────────────────────────────────────────────────────────

export interface ThinkingToolDeps {
  overrideManager: SessionOverrideManager;
  config: AgentConfig;
  bus: EventBus;
  workspaceDir: string;
  /**
   * Timeout for max approval waits (ms). Default 5 minutes.
   * Overridable for tests.
   */
  approvalTimeoutMs?: number;
}

export function createThinkingTool(deps: ThinkingToolDeps): ToolDefinition {
  const approvalTimeoutMs = deps.approvalTimeoutMs ?? 5 * 60 * 1000;

  return {
    name: 'thinking',
    description:
      "Dial adaptive-thinking effort up or down for this session. Use when a " +
      "task genuinely needs more (or less) reasoning than the current setting. " +
      "Effort levels: low, medium, high, max. `max` requires user approval via " +
      "a button prompt; the tool will wait up to 5 minutes for the response. " +
      "Only works when the active model alias is configured for adaptive " +
      "thinking. Effort persists until explicitly changed (via another thinking " +
      "call or /mode). Always provide a specific `reason` — generic reasons " +
      "suggest the dial isn't needed.",
    parameters: {
      type: 'object',
      properties: {
        effort: {
          type: 'string',
          enum: ['low', 'medium', 'high', 'xhigh', 'max'],
          description:
            'Effort level. low=short reasoning, medium=default, high=deep, ' +
            'max=exhaustive (requires approval).',
        },
        turns: {
          type: 'number',
          description:
            '(Deprecated, ignored) Formerly controlled lease duration. Effort now ' +
            'persists until explicitly changed. Kept for backward compatibility.',
        },
        reason: {
          type: 'string',
          description:
            'Specific reason this effort is warranted. Not generic ("this is hard") — ' +
            'name the concrete complexity ("debugging concurrent race with 3 actors, ' +
            'need to enumerate interleavings").',
        },
      },
      required: ['effort', 'reason'],
    },

    async handler(params, ctx): Promise<ToolResult> {
      const sessionKey = ctx.sessionKey;

      // ── Validate params ───────────────────────────────────────────────────
      const effort = params.effort as Effort | undefined;
      if (!effort || !VALID_EFFORTS.includes(effort)) {
        return {
          status: 'error',
          error: `invalid effort '${effort}'. Must be one of: ${VALID_EFFORTS.join(', ')}.`,
        };
      }
      const reason = typeof params.reason === 'string' ? params.reason.trim() : '';
      if (reason.length < 10) {
        return {
          status: 'error',
          error:
            "reason must be a specific articulation of why this effort is " +
            "warranted (minimum 10 characters). Generic reasons aren't useful " +
            "for calibration review.",
        };
      }
      const turnsRaw = typeof params.turns === 'number' ? params.turns : 5;
      const turns = Math.max(1, Math.min(30, Math.floor(turnsRaw)));

      // ── Check session supports adaptive thinking ──────────────────────────
      const { adaptive, alias } = isAdaptiveForSession(sessionKey, deps.overrideManager, deps.config);
      if (!adaptive) {
        appendLog(deps.workspaceDir, {
          sessionKey, effort, turns, reason,
          outcome: 'rejected',
          rejectReason: `alias '${alias}' is not adaptive`,
        });
        return {
          status: 'error',
          error:
            `Active alias '${alias}' is not configured for adaptive thinking. ` +
            `This tool only works with aliases that declare \`thinking: 'adaptive'\`. ` +
            `For extended (budget-based) thinking models, use /mode to switch presets.`,
        };
      }

      // ── Gate decision ─────────────────────────────────────────────────────
      if (effort === 'max') {
        const approved = await requestMaxApproval(
          deps.bus,
          ctx.sessionKey,
          reason,
          turns,
          approvalTimeoutMs,
        );

        if (!approved.ok) {
          appendLog(deps.workspaceDir, {
            sessionKey, effort, turns, reason,
            outcome: approved.reason === 'timeout' ? 'timeout' : 'denied',
          });
          return {
            status: 'error',
            error:
              approved.reason === 'timeout'
                ? 'max thinking approval timed out after 5 minutes. Try `high` instead, or rephrase why max is warranted.'
                : 'max thinking was denied by the user. Try `high` instead, or rephrase why max is warranted.',
          };
        }
      }

      // ── Apply ─────────────────────────────────────────────────────────────
      // Merge with existing override to preserve model/maxTokens if already set.
      // Use sticky lease — effort persists until explicitly changed via another
      // thinking() call or /mode. No automatic decay.
      const existingOverride = deps.overrideManager.getOverride(sessionKey);
      const mergedConfig = {
        ...existingOverride?.config,
        thinking: thinkingFor(effort),
      };
      deps.overrideManager.applyOverride(
        sessionKey,
        mergedConfig,
        { type: 'sticky' },
        `thinking tool: ${reason}`,
      );

      appendLog(deps.workspaceDir, {
        sessionKey, effort, turns, reason,
        outcome: 'applied',
      });

      return {
        status: 'success',
        data: {
          effort,
          reason,
          note:
            effort === 'max'
              ? `Max thinking approved and active until explicitly changed.`
              : `Thinking effort set to ${effort} until explicitly changed.`,
        },
      };
    },
  };
}

// ─── Approval flow ────────────────────────────────────────────────────────────

/**
 * Send an approval prompt and await the user's button click.
 * Returns ok=true if approved, ok=false with reason on deny/timeout.
 */
async function requestMaxApproval(
  bus: EventBus,
  sessionKey: string,
  reason: string,
  turns: number,
  timeoutMs: number,
): Promise<{ ok: boolean; reason?: 'denied' | 'timeout' }> {
  const token = randomUUID().slice(0, 8);

  // Extract channel + user from sessionKey: "agent:<channel>:<kind>:<userId>"
  const { channel, userId } = parseSessionKey(sessionKey);

  const promise = new Promise<{ ok: boolean; reason?: 'denied' | 'timeout' }>((resolve) => {
    const timer = setTimeout(() => {
      pendingApprovals.delete(token);
      resolve({ ok: false, reason: 'timeout' });
    }, timeoutMs);

    pendingApprovals.set(token, {
      resolve: (approved) => resolve({ ok: approved, reason: approved ? undefined : 'denied' }),
      timer,
      sessionKey,
      effort: 'max',
      turns,
      reason,
    });
  });

  // Send the approval prompt with two inline buttons.
  // callback_data = text sent when clicked; command-router consumes these.
  const message =
    `🧠 Request to enable MAX thinking for ${turns} turn${turns === 1 ? '' : 's'}.\n\n` +
    `Reason: ${reason}\n\n` +
    `Approve?`;

  const sendEvent = new MessageSendEvent(
    channel,
    userId,
    message,
    undefined, // media
    undefined, // classification
    'thinking-tool',
    sessionKey,
  );
  // Attach buttons via post-construction augmentation (project convention —
  // see operations/executor.ts:504 for another example).
  (sendEvent as unknown as { buttons: Array<Array<{ text: string; callbackData: string }>> }).buttons = [
    [
      { text: '✅ Approve', callbackData: `/thinking-approve ${token}` },
      { text: '❌ Deny', callbackData: `/thinking-deny ${token}` },
    ],
  ];
  bus.emitSync(sendEvent);

  return promise;
}

/**
 * Parse a session key into channel + userId.
 * Format: "agent:<channel>:<kind>:<userId>" or falls back gracefully.
 */
function parseSessionKey(sessionKey: string): { channel: string; userId: string } {
  const parts = sessionKey.split(':');
  // agent:channel:kind:userId → parts[1]=channel, parts[3]=userId
  // main:channel:userId      → parts[0]=main, parts[1]=channel, parts[2]=userId
  if (parts[0] === 'main' || parts[0] === 'agent') {
    return {
      channel: parts[1] ?? '',
      userId: parts[parts.length - 1] ?? '',
    };
  }
  return { channel: '', userId: sessionKey };
}
