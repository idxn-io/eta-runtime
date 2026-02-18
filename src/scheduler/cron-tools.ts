/**
 * src/scheduler/cron-tools.ts
 *
 * Cron management tools — registered with ToolRegistry so the agent can manage
 * its own schedule via natural language.
 *
 * Tools:
 *   cron_list    — List all cron jobs
 *   cron_add     — Add a new cron job
 *   cron_update  — Update an existing cron job
 *   cron_remove  — Remove a cron job
 *   cron_run     — Force-run a job immediately
 *   cron_runs    — Get run history for a job
 *
 * All tools follow the established pattern:
 * - Never throw — return { status: 'error', error: '...' } on failure
 * - Params validated by ToolRegistry before handler is called
 * - Parameters schema follows JSON Schema
 */

import { randomUUID } from 'node:crypto';
import type { ToolDefinition, ToolResult } from '../tools/types.js';
import type { JobStore } from './job-store.js';
import type { Scheduler } from './scheduler.js';
import type { CronJobDefinition, ScheduleConfig, JobPayload, DeliveryConfig } from './types.js';
import { validateCronExpr } from './schedule-parser.js';

// ─── createCronTools ──────────────────────────────────────────────────────────

/**
 * Create all cron tool definitions, bound to the provided store and scheduler.
 * The scheduler is needed for cron_run (force execution).
 */
export function createCronTools(store: JobStore, scheduler: Scheduler): ToolDefinition[] {
  return [
    cronListTool(store),
    cronAddTool(store),
    cronUpdateTool(store),
    cronRemoveTool(store),
    cronRunTool(scheduler),
    cronRunsTool(store),
  ];
}

// ─── cron_list ────────────────────────────────────────────────────────────────

function cronListTool(store: JobStore): ToolDefinition {
  return {
    name: 'cron_list',
    description:
      'List scheduled cron jobs. By default shows only enabled jobs. Set includeDisabled=true to see all.',
    parameters: {
      type: 'object',
      properties: {
        includeDisabled: {
          type: 'boolean',
          description: 'Include disabled jobs in the list. Default: false.',
        },
      },
      required: [],
    },
    async handler(params): Promise<ToolResult> {
      try {
        const includeDisabled = params['includeDisabled'] === true;
        const jobs = store.list(includeDisabled);

        if (jobs.length === 0) {
          return {
            status: 'success',
            data: { jobs: [], count: 0, message: 'No scheduled jobs.' },
          };
        }

        const summary = jobs.map((j) => ({
          id: j.id,
          name: j.name,
          schedule: j.schedule,
          payload: j.payload,
          delivery: j.delivery,
          sessionTarget: j.sessionTarget,
          enabled: j.enabled,
          nextRunAt: j.nextRunAt
            ? new Date(j.nextRunAt).toISOString()
            : null,
          lastRunAt: j.lastRunAt
            ? new Date(j.lastRunAt).toISOString()
            : null,
        }));

        return { status: 'success', data: { jobs: summary, count: summary.length } };
      } catch (err) {
        return { status: 'error', error: String(err) };
      }
    },
  };
}

// ─── cron_add ─────────────────────────────────────────────────────────────────

function cronAddTool(store: JobStore): ToolDefinition {
  return {
    name: 'cron_add',
    description: `Add a new scheduled job. 
Schedule kinds:
  - cron: standard 5-field cron expression (e.g. "0 9 * * 1-5" = 9am weekdays)
  - every: recurring interval in milliseconds (e.g. 3600000 = every hour)  
  - at: one-shot ISO timestamp (e.g. "2025-03-01T10:00:00")

Payload kinds:
  - systemEvent: inject text into the main session (good for heartbeats)
  - agentTurn: run isolated inference and optionally deliver result

Session target:
  - main: inject into existing main session (use with systemEvent)
  - isolated: create a fresh session for this job (use with agentTurn)`,
    parameters: {
      type: 'object',
      properties: {
        name: {
          type: 'string',
          description: 'Human-readable name for the job.',
        },
        scheduleKind: {
          type: 'string',
          enum: ['cron', 'every', 'at'],
          description: 'Schedule type.',
        },
        cronExpr: {
          type: 'string',
          description: 'Cron expression (required when scheduleKind=cron). 5-field format.',
        },
        cronTz: {
          type: 'string',
          description: 'Timezone for cron expression (default: America/New_York).',
        },
        everyMs: {
          type: 'number',
          description: 'Interval in milliseconds (required when scheduleKind=every).',
        },
        at: {
          type: 'string',
          description: 'ISO timestamp for one-shot execution (required when scheduleKind=at).',
        },
        payloadKind: {
          type: 'string',
          enum: ['systemEvent', 'agentTurn'],
          description: 'What to do when the job fires.',
        },
        payloadText: {
          type: 'string',
          description: 'Text to inject into session (required when payloadKind=systemEvent).',
        },
        payloadMessage: {
          type: 'string',
          description: 'Message for the agent (required when payloadKind=agentTurn).',
        },
        payloadModel: {
          type: 'string',
          description: 'Model override for agentTurn jobs.',
        },
        payloadTimeoutSeconds: {
          type: 'number',
          description: 'Execution timeout in seconds for agentTurn jobs.',
        },
        sessionTarget: {
          type: 'string',
          enum: ['main', 'isolated'],
          description: 'Session context: main = inject into existing session, isolated = fresh session.',
        },
        deliveryMode: {
          type: 'string',
          enum: ['none', 'announce'],
          description: 'How to deliver results. announce = send to channel/user.',
        },
        deliveryChannel: {
          type: 'string',
          description: 'Channel for result delivery (e.g. "telegram").',
        },
        deliveryTo: {
          type: 'string',
          description: 'User ID for result delivery.',
        },
        mainSessionKey: {
          type: 'string',
          description: 'Main session key for systemEvent jobs (e.g. "main:telegram:12345").',
        },
        enabled: {
          type: 'boolean',
          description: 'Whether the job starts enabled. Default: true.',
        },
      },
      required: ['name', 'scheduleKind', 'payloadKind', 'sessionTarget'],
    },
    async handler(params): Promise<ToolResult> {
      try {
        // Build schedule config
        let schedule: ScheduleConfig;
        const kind = params['scheduleKind'] as string;

        if (kind === 'cron') {
          const expr = params['cronExpr'] as string | undefined;
          if (!expr) return { status: 'error', error: 'cronExpr is required for cron schedules' };
          const validErr = validateCronExpr(expr);
          if (validErr) return { status: 'error', error: `Invalid cron expression: ${validErr}` };
          schedule = { kind: 'cron', expr, tz: params['cronTz'] as string | undefined };
        } else if (kind === 'every') {
          const everyMs = params['everyMs'] as number | undefined;
          if (!everyMs || everyMs <= 0) return { status: 'error', error: 'everyMs must be a positive number' };
          schedule = { kind: 'every', everyMs };
        } else if (kind === 'at') {
          const at = params['at'] as string | undefined;
          if (!at) return { status: 'error', error: 'at is required for one-shot schedules' };
          if (isNaN(Date.parse(at))) return { status: 'error', error: 'at must be a valid ISO timestamp' };
          schedule = { kind: 'at', at };
        } else {
          return { status: 'error', error: `Unknown scheduleKind: ${kind}` };
        }

        // Build payload
        let payload: JobPayload;
        const payloadKind = params['payloadKind'] as string;

        if (payloadKind === 'systemEvent') {
          const text = params['payloadText'] as string | undefined;
          if (!text) return { status: 'error', error: 'payloadText is required for systemEvent payloads' };
          payload = { kind: 'systemEvent', text };
        } else if (payloadKind === 'agentTurn') {
          const message = params['payloadMessage'] as string | undefined;
          if (!message) return { status: 'error', error: 'payloadMessage is required for agentTurn payloads' };
          payload = {
            kind: 'agentTurn',
            message,
            model: params['payloadModel'] as string | undefined,
            timeoutSeconds: params['payloadTimeoutSeconds'] as number | undefined,
          };
        } else {
          return { status: 'error', error: `Unknown payloadKind: ${payloadKind}` };
        }

        // Build delivery
        const delivery: DeliveryConfig = {
          mode: (params['deliveryMode'] as 'none' | 'announce') ?? 'none',
          channel: params['deliveryChannel'] as string | undefined,
          to: params['deliveryTo'] as string | undefined,
        };

        const job: CronJobDefinition = {
          id: randomUUID(),
          name: params['name'] as string,
          schedule,
          payload,
          delivery,
          sessionTarget: params['sessionTarget'] as 'main' | 'isolated',
          enabled: params['enabled'] !== false,
          createdAt: Date.now(),
          mainSessionKey: params['mainSessionKey'] as string | undefined,
        };

        store.add(job);

        return {
          status: 'success',
          data: { jobId: job.id, message: `Job '${job.name}' created (id: ${job.id})` },
        };
      } catch (err) {
        return { status: 'error', error: String(err) };
      }
    },
  };
}

// ─── cron_update ──────────────────────────────────────────────────────────────

function cronUpdateTool(store: JobStore): ToolDefinition {
  return {
    name: 'cron_update',
    description: 'Update an existing cron job. Only the fields you provide are changed.',
    parameters: {
      type: 'object',
      properties: {
        jobId: {
          type: 'string',
          description: 'The job ID to update.',
        },
        name: { type: 'string', description: 'New name for the job.' },
        enabled: { type: 'boolean', description: 'Enable or disable the job.' },
        mainSessionKey: { type: 'string', description: 'Update the main session key.' },
      },
      required: ['jobId'],
    },
    async handler(params): Promise<ToolResult> {
      try {
        const jobId = params['jobId'] as string;
        const patch: Partial<CronJobDefinition> = {};

        if (params['name'] !== undefined) patch.name = params['name'] as string;
        if (params['enabled'] !== undefined) patch.enabled = params['enabled'] as boolean;
        if (params['mainSessionKey'] !== undefined)
          patch.mainSessionKey = params['mainSessionKey'] as string;

        store.update(jobId, patch);

        return {
          status: 'success',
          data: { jobId, message: `Job '${jobId}' updated` },
        };
      } catch (err) {
        return { status: 'error', error: String(err) };
      }
    },
  };
}

// ─── cron_remove ─────────────────────────────────────────────────────────────

function cronRemoveTool(store: JobStore): ToolDefinition {
  return {
    name: 'cron_remove',
    description: 'Remove a cron job permanently. This cannot be undone.',
    parameters: {
      type: 'object',
      properties: {
        jobId: {
          type: 'string',
          description: 'The job ID to remove.',
        },
      },
      required: ['jobId'],
    },
    async handler(params): Promise<ToolResult> {
      try {
        const jobId = params['jobId'] as string;
        const existing = store.get(jobId);
        if (existing === undefined) {
          return { status: 'error', error: `Job '${jobId}' not found` };
        }
        store.remove(jobId);
        return {
          status: 'success',
          data: { jobId, message: `Job '${existing.name}' removed` },
        };
      } catch (err) {
        return { status: 'error', error: String(err) };
      }
    },
  };
}

// ─── cron_run ─────────────────────────────────────────────────────────────────

function cronRunTool(scheduler: Scheduler): ToolDefinition {
  return {
    name: 'cron_run',
    description: 'Force-run a cron job immediately, regardless of its schedule.',
    parameters: {
      type: 'object',
      properties: {
        jobId: {
          type: 'string',
          description: 'The job ID to run now.',
        },
      },
      required: ['jobId'],
    },
    async handler(params): Promise<ToolResult> {
      try {
        const jobId = params['jobId'] as string;
        const run = await scheduler.forceRun(jobId);
        return {
          status: 'success',
          data: {
            runId: run.id,
            status: run.status,
            result: run.result,
            error: run.error,
            durationMs: run.completedAt ? run.completedAt - run.startedAt : null,
          },
        };
      } catch (err) {
        return { status: 'error', error: String(err) };
      }
    },
  };
}

// ─── cron_runs ────────────────────────────────────────────────────────────────

function cronRunsTool(store: JobStore): ToolDefinition {
  return {
    name: 'cron_runs',
    description: 'Get recent run history for a cron job.',
    parameters: {
      type: 'object',
      properties: {
        jobId: {
          type: 'string',
          description: 'The job ID to get run history for.',
        },
        limit: {
          type: 'number',
          description: 'Maximum number of runs to return. Default: 10.',
        },
      },
      required: ['jobId'],
    },
    async handler(params): Promise<ToolResult> {
      try {
        const jobId = params['jobId'] as string;
        const limit = (params['limit'] as number | undefined) ?? 10;
        const runs = store.getRuns(jobId, limit);

        const formatted = runs.map((r) => ({
          id: r.id,
          startedAt: new Date(r.startedAt).toISOString(),
          completedAt: r.completedAt ? new Date(r.completedAt).toISOString() : null,
          status: r.status,
          durationMs: r.completedAt ? r.completedAt - r.startedAt : null,
          result: r.result ? r.result.slice(0, 500) : null, // truncate for display
          error: r.error ?? null,
          tokensUsed: r.tokensUsed ?? null,
        }));

        return {
          status: 'success',
          data: { jobId, runs: formatted, count: formatted.length },
        };
      } catch (err) {
        return { status: 'error', error: String(err) };
      }
    },
  };
}
