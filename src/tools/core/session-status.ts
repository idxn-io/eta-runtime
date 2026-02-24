/**
 * src/tools/core/session-status.ts
 *
 * session_status tool — introspection for the agent's current state.
 *
 * Returns: date, time, timezone, sessionKey, messageCount, tokenBudget,
 * and temporal context (session age, time since last activity, boot count).
 * Takes no parameters — it always describes the current session.
 *
 * This is the agent's equivalent of "what time is it / where am I?".
 * Useful for grounding the agent in its current context after long sessions.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import type { ToolDefinition, ToolResult } from '../types.js';

/** Format milliseconds to human-friendly duration */
function formatDuration(ms: number): string {
  if (ms < 60_000) return '< 1m';
  const minutes = Math.floor(ms / 60_000);
  const hours = Math.floor(minutes / 60);
  const days = Math.floor(hours / 24);

  if (days > 0) {
    const remainHours = hours % 24;
    return remainHours > 0 ? `${days}d ${remainHours}h` : `${days}d`;
  }
  if (hours > 0) {
    const remainMin = minutes % 60;
    return remainMin > 0 ? `${hours}h ${remainMin}m` : `${hours}h`;
  }
  return `${minutes}m`;
}

/** Read boot counter for a session key */
function readBootCount(sessionsDir: string, sessionKey: string): number {
  try {
    const counterPath = path.join(sessionsDir, '.boot-counter.json');
    const raw = fs.readFileSync(counterPath, 'utf-8');
    const counters = JSON.parse(raw) as Record<string, number>;
    return counters[sessionKey] ?? 0;
  } catch {
    return 0;
  }
}

export const sessionStatusTool: ToolDefinition = {
  name: 'session_status',
  description:
    'Get the current session status: date, time, timezone, session key, ' +
    'message count, and token budget (used/limit/remaining).',
  parameters: {
    type: 'object',
    properties: {},
    required: [],
  },

  async handler(_params, context): Promise<ToolResult> {
    const now = new Date();

    // Timezone — try Intl, fall back to offset string
    let timezone = 'UTC';
    try {
      timezone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    } catch {
      // Intl might not be available in all environments
    }

    const date = now.toLocaleDateString('en-US', {
      weekday: 'long',
      year: 'numeric',
      month: 'long',
      day: 'numeric',
    });

    const time = now.toLocaleTimeString('en-US', {
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: false,
    });

    // Temporal context — boot count from persisted counter file
    // The counter file lives in the sessions dir (sibling of workspace)
    const sessionsDir = path.resolve(context.workspaceDir, '..', 'sessions');
    const bootCount = readBootCount(sessionsDir, context.sessionKey);

    return {
      status: 'success',
      data: {
        date,
        time,
        timezone,
        isoTimestamp: now.toISOString(),
        sessionKey: context.sessionKey,
        bootCount,
      },
    };
  },
};
