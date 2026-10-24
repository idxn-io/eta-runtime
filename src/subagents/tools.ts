/**
 * src/subagents/tools.ts
 *
 * Sub-agent management tools — registered with ToolRegistry so the main agent
 * can spawn, monitor, steer, and kill sub-agents via natural language.
 *
 * Tools:
 *   subagent_spawn    — Spawn a new sub-agent for an isolated task
 *   subagent_send     — Send a correction message to a running sub-agent
 *   subagent_list     — List sub-agent runs (optionally filtered)
 *   subagent_kill     — Kill a running sub-agent
 *   subagent_history  — Get the last N messages from a sub-agent's session
 *
 * All tools follow the established pattern:
 * - Never throw — return { status: 'error', error: '...' } on failure
 * - Handler exceptions are caught by ToolRegistry
 * - Parameters follow JSON Schema
 */

import type { ToolDefinition, ToolResult } from '../tools/types.js';
import { messageToText } from '../core/index.js';
import type { SessionManager } from '../sessions/index.js';
import type { SubAgentManager } from './manager.js';

// ─── createSubAgentTools ──────────────────────────────────────────────────────

/**
 * Create all sub-agent tool definitions, bound to the provided manager.
 * The sessionManager is needed for subagent_history (session history lookup).
 */
export function createSubAgentTools(
  manager: SubAgentManager,
  sessionManager: SessionManager,
): ToolDefinition[] {
  return [
    subagentSpawnTool(manager),
    subagentSendTool(manager),
    subagentListTool(manager),
    subagentKillTool(manager),
    subagentHistoryTool(manager, sessionManager),
  ];
}

// ─── subagent_spawn ───────────────────────────────────────────────────────────

function subagentSpawnTool(manager: SubAgentManager): ToolDefinition {
  return {
    name: 'subagent_spawn',
    description:
      'Spawn a new sub-agent to handle an isolated task asynchronously. ' +
      'Returns immediately with a runId. The sub-agent runs its inference loop ' +
      'in the background and announces results back to the parent session when done. ' +
      'Maximum 10 concurrent sub-agents.',
    parameters: {
      type: 'object',
      properties: {
        task: {
          type: 'string',
          description:
            'Full task description — the sub-agent\'s initial user message. ' +
            'Be specific: the sub-agent gets the same tools and system prompt as the main agent.',
        },
        label: {
          type: 'string',
          description:
            'Human-readable label for this sub-agent run. ' +
            'Defaults to the first 50 characters of the task.',
        },
        model: {
          type: 'string',
          description:
            'Model alias or full model id to use. Defaults to the agent\'s primary model.',
        },
        timeoutSeconds: {
          type: 'number',
          description:
            'Maximum runtime in seconds. 0 = no timeout. Default: 600 (10 minutes).',
        },
        cleanup: {
          type: 'string',
          enum: ['keep', 'delete'],
          description:
            'Session cleanup after completion. ' +
            '"keep" (default) preserves history for subagent_history. ' +
            '"delete" archives the session immediately.',
        },
        noTools: {
          type: 'boolean',
          description:
            'When true, the sub-agent runs with NO tools — pure text inference only. ' +
            'Used for security-sensitive tasks where the sub-agent must not be able to ' +
            'execute anything. This is a structural guarantee, not a prompt instruction.',
        },
      },
      required: ['task'],
    },
    async handler(params, context): Promise<ToolResult> {
      const task = params['task'] as string;
      const rawLabel = params['label'] as string | undefined;
      const label = rawLabel ?? task.slice(0, 50).replace(/\n/g, ' ');
      const model = params['model'] as string | undefined;
      const timeoutSeconds = params['timeoutSeconds'] as number | undefined;
      const cleanup = params['cleanup'] as 'keep' | 'delete' | undefined;
      const noTools = params['noTools'] as boolean | undefined;

      const { runId, sessionKey } = await manager.spawn({
        task,
        label,
        model,
        timeoutSeconds,
        cleanup,
        noTools,
        parentSessionKey: context.sessionKey,
      });

      return {
        status: 'success',
        data: {
          runId,
          sessionKey,
          label,
          status: 'accepted',
          message:
            `Sub-agent '${label}' spawned (${runId}). ` +
            `Results will be announced to this session when complete.`,
        },
      };
    },
  };
}

// ─── subagent_send ────────────────────────────────────────────────────────────

function subagentSendTool(manager: SubAgentManager): ToolDefinition {
  return {
    name: 'subagent_send',
    description:
      'Send a correction or additional instruction to a running sub-agent. ' +
      'Waits for the sub-agent\'s response and returns it. ' +
      'Use this to steer a sub-agent mid-task, or to resume a paused one ' +
      '(paused = hit its iteration budget mid-task; session kept, you decide whether to continue).',
    parameters: {
      type: 'object',
      properties: {
        target: {
          type: 'string',
          description: 'runId or sessionKey of the sub-agent to message.',
        },
        message: {
          type: 'string',
          description: 'The correction or instruction to send.',
        },
        timeoutSeconds: {
          type: 'number',
          description: 'How long to wait for a response in seconds. Default: 300.',
        },
      },
      required: ['target', 'message'],
    },
    async handler(params): Promise<ToolResult> {
      const target = params['target'] as string;
      const message = params['message'] as string;
      const timeoutSeconds = params['timeoutSeconds'] as number | undefined;

      const response = await manager.send(target, message, timeoutSeconds);

      return {
        status: 'success',
        data: { response },
      };
    },
  };
}

// ─── subagent_list ────────────────────────────────────────────────────────────

function subagentListTool(manager: SubAgentManager): ToolDefinition {
  return {
    name: 'subagent_list',
    description:
      'List sub-agent runs. Optionally filter by status. ' +
      'Shows all runs (running, done, failed, killed, timeout).',
    parameters: {
      type: 'object',
      properties: {
        status: {
          type: 'string',
          enum: ['running', 'paused', 'done', 'failed', 'killed', 'timeout'],
          description:
            'Filter runs by status. Omit to list all runs.',
        },
      },
      required: [],
    },
    async handler(params, context): Promise<ToolResult> {
      const status = params['status'] as string | undefined;

      const runs = manager.list({
        parentSessionKey: context.sessionKey,
        status,
      });

      return {
        status: 'success',
        data: {
          runs: runs.map((r) => ({
            runId: r.runId,
            sessionKey: r.sessionKey,
            label: r.label,
            status: r.status,
            model: r.model,
            startedAt: r.startedAt,
            endedAt: r.endedAt,
            result: r.result,
            error: r.error,
          })),
          count: runs.length,
        },
      };
    },
  };
}

// ─── subagent_kill ────────────────────────────────────────────────────────────

function subagentKillTool(manager: SubAgentManager): ToolDefinition {
  return {
    name: 'subagent_kill',
    description:
      'Kill a running sub-agent. ' +
      'The sub-agent\'s inference loop will exit between tool calls. ' +
      'Results are NOT announced to the parent for killed runs.',
    parameters: {
      type: 'object',
      properties: {
        target: {
          type: 'string',
          description: 'runId or sessionKey of the sub-agent to kill.',
        },
      },
      required: ['target'],
    },
    async handler(params): Promise<ToolResult> {
      const target = params['target'] as string;
      const killed = manager.kill(target);

      if (!killed) {
        const run = manager.get(target);
        if (!run) {
          return {
            status: 'error',
            error: `Sub-agent not found: ${target}`,
          };
        }
        return {
          status: 'success',
          data: {
            killed: false,
            message: `Sub-agent '${target}' is not running (status: ${run.status})`,
          },
        };
      }

      return {
        status: 'success',
        data: { killed: true },
      };
    },
  };
}

// ─── subagent_history ─────────────────────────────────────────────────────────

function subagentHistoryTool(
  manager: SubAgentManager,
  sessionManager: SessionManager,
): ToolDefinition {
  return {
    name: 'subagent_history',
    description:
      'Get the last N messages from a sub-agent\'s conversation session. ' +
      'Useful for reviewing what a sub-agent did before it completed or failed.',
    parameters: {
      type: 'object',
      properties: {
        target: {
          type: 'string',
          description: 'runId or sessionKey of the sub-agent.',
        },
        limit: {
          type: 'number',
          description: 'Number of recent messages to return. Default: 5.',
        },
      },
      required: ['target'],
    },
    async handler(params): Promise<ToolResult> {
      const target = params['target'] as string;
      const limit = typeof params['limit'] === 'number' ? params['limit'] : 5;

      const run = manager.get(target);
      if (!run) {
        return {
          status: 'error',
          error: `Sub-agent not found: ${target}`,
        };
      }

      const history = sessionManager.getHistory(run.sessionKey);
      const messages = history.slice(-limit).map((m) => ({
        role: m.role,
        content: messageToText(m.content).slice(0, 1000), // truncate long messages
        toolCalls: m.toolCalls?.map((tc) => ({ id: tc.id, name: tc.name })),
      }));

      return {
        status: 'success',
        data: {
          runId: run.runId,
          sessionKey: run.sessionKey,
          label: run.label,
          status: run.status,
          messages,
          total: history.length,
        },
      };
    },
  };
}
