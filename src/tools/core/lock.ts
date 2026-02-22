/**
 * src/tools/core/lock.ts
 *
 * Agent-facing tools for repo lockfile management.
 *
 * Tools:
 * - lock_claim:   Claim paths in a repo for exclusive access
 * - lock_release: Release your claims
 * - lock_status:  View all active claims in a repo
 *
 * Created via factory function so agent name can be bound at boot time.
 */

import type { ToolDefinition, ToolResult } from '../types.js';
import {
  acquireClaim,
  releaseClaim,
  lockStatus,
  formatConflicts,
} from '../lockfile.js';

/**
 * Create lock management tools bound to a specific agent name.
 */
export function createLockTools(agentName: string): ToolDefinition[] {
  return [
    createLockClaimTool(agentName),
    createLockReleaseTool(agentName),
    lockStatusTool,
  ];
}

// ─── lock_claim ───────────────────────────────────────────────────────────────

function createLockClaimTool(agentName: string): ToolDefinition {
  return {
    name: 'lock_claim',
    description:
      'Claim paths in a repository for exclusive write access. Other agents/sessions ' +
      'will be blocked from writing to overlapping paths. Multiple non-overlapping ' +
      'claims can coexist. Claims auto-expire after ttlMinutes (default 30).',
    parameters: {
      type: 'object',
      properties: {
        repoDir: {
          type: 'string',
          description: 'Repository root directory (absolute path)',
        },
        paths: {
          type: 'array',
          items: { type: 'string' },
          description:
            'Paths to claim, relative to repo root. Directories should end with /. ' +
            'Example: ["src/runtime/boot.ts", "src/channels/"]',
        },
        intent: {
          type: 'string',
          description: 'Brief description of what you intend to do',
        },
        ttlMinutes: {
          type: 'number',
          description: 'Claim duration in minutes (default 30). Auto-expires after this.',
        },
        force: {
          type: 'boolean',
          description: 'Force claim even if overlapping claims exist (default false)',
        },
      },
      required: ['repoDir', 'paths', 'intent'],
    },

    async handler(params, context): Promise<ToolResult> {
      const repoDir = params['repoDir'] as string;
      const paths = params['paths'] as string[];
      const intent = params['intent'] as string;
      const ttlMinutes = (params['ttlMinutes'] as number | undefined) ?? 30;
      const force = (params['force'] as boolean | undefined) ?? false;

      const result = acquireClaim(
        repoDir,
        {
          agent: agentName,
          session: context.sessionKey,
          intent,
          paths,
          ttlMs: ttlMinutes * 60 * 1000,
        },
        force,
      );

      if (!result.success) {
        return {
          status: 'error',
          error:
            `Cannot claim — conflicts with existing claims:\n${formatConflicts(result.conflicts)}\n\n` +
            `Use force=true to override, or wait for the claim to expire.`,
        };
      }

      return {
        status: 'success',
        data: {
          lockfilePath: result.lockfilePath,
          claimed: paths,
          expiresInMinutes: ttlMinutes,
          conflicts: result.conflicts.length > 0
            ? `⚠️ Forced over conflicts:\n${formatConflicts(result.conflicts)}`
            : null,
        },
      };
    },
  };
}

// ─── lock_release ─────────────────────────────────────────────────────────────

function createLockReleaseTool(agentName: string): ToolDefinition {
  return {
    name: 'lock_release',
    description:
      'Release your lock claims on a repository. Call this after committing your changes.',
    parameters: {
      type: 'object',
      properties: {
        repoDir: {
          type: 'string',
          description: 'Repository root directory (absolute path)',
        },
      },
      required: ['repoDir'],
    },

    async handler(params, context): Promise<ToolResult> {
      const repoDir = params['repoDir'] as string;

      const result = releaseClaim(repoDir, agentName, context.sessionKey);

      return {
        status: 'success',
        data: {
          released: result.released,
          lockfilePath: result.lockfilePath,
        },
      };
    },
  };
}

// ─── lock_status ──────────────────────────────────────────────────────────────

const lockStatusTool: ToolDefinition = {
  name: 'lock_status',
  description:
    'View all active lock claims in a repository. Shows who is working where.',
  parameters: {
    type: 'object',
    properties: {
      dir: {
        type: 'string',
        description: 'Any directory in or under the repository',
      },
    },
    required: ['dir'],
  },

  async handler(params): Promise<ToolResult> {
    const dir = params['dir'] as string;
    const status = lockStatus(dir);

    if (!status.lockfilePath || status.claims.length === 0) {
      return {
        status: 'success',
        data: { locked: false, message: 'No active claims found.' },
      };
    }

    return {
      status: 'success',
      data: {
        lockfilePath: status.lockfilePath,
        claims: status.claims.map((c) => ({
          agent: c.agent,
          session: c.session,
          intent: c.intent,
          paths: c.paths,
          since: c.since,
          expiresAt: c.expiresAt,
        })),
      },
    };
  },
};
