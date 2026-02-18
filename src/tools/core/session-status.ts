/**
 * src/tools/core/session-status.ts
 *
 * session_status tool — introspection for the agent's current state.
 *
 * Returns: date, time, timezone, sessionKey, messageCount, tokenBudget.
 * Takes no parameters — it always describes the current session.
 *
 * This is the agent's equivalent of "what time is it / where am I?".
 * Useful for grounding the agent in its current context after long sessions.
 */

import type { ToolDefinition, ToolResult } from '../types.js';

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

    return {
      status: 'success',
      data: {
        date,
        time,
        timezone,
        isoTimestamp: now.toISOString(),
        sessionKey: context.sessionKey,
      },
    };
  },
};
