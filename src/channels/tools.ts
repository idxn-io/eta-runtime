/**
 * src/channels/tools.ts
 *
 * Agent-facing tools for channel lifecycle management.
 *
 * Tools:
 *   channel_status  — list all channels and their state (running/failed/stopped)
 *   channel_restart — stop + recreate + start a channel by ID
 *
 * These let the agent autonomously recover from channel failures
 * (e.g. EADDRINUSE on the browser channel) by killing orphaned processes
 * and retrying the bind.
 */

import type { ToolDefinition, ToolResult } from '../tools/types.js';
import type { ChannelManager } from './manager.js';

// ─── Tool factories ───────────────────────────────────────────────────────────

export function createChannelTools(manager: ChannelManager): ToolDefinition[] {
  return [
    makeChannelStatusTool(manager),
    makeChannelRestartTool(manager),
  ];
}

// ─── channel_status ───────────────────────────────────────────────────────────

function makeChannelStatusTool(manager: ChannelManager): ToolDefinition {
  return {
    name: 'channel_status',
    description:
      'List all channel plugins and their current state (running, failed, or stopped). ' +
      'Shows error details for failed channels. Use this to diagnose connectivity issues.',
    parameters: {
      type: 'object',
      properties: {},
      required: [],
    },

    async handler(_params, _context): Promise<ToolResult> {
      const statuses = manager.status();
      return {
        status: 'success',
        data: { channels: statuses },
      };
    },
  };
}

// ─── channel_restart ──────────────────────────────────────────────────────────

function makeChannelRestartTool(manager: ChannelManager): ToolDefinition {
  return {
    name: 'channel_restart',
    description:
      'Restart a channel plugin by ID. Stops the existing connection (if running), ' +
      'recreates the plugin from config, and starts it fresh. ' +
      'Use this to recover from failures like EADDRINUSE (kill the orphaned process first ' +
      'with exec, then restart the channel) or to refresh a stale connection.',
    parameters: {
      type: 'object',
      properties: {
        channelId: {
          type: 'string',
          description: 'Channel ID to restart (e.g. "browser", "telegram", "mesh-hub")',
        },
      },
      required: ['channelId'],
    },

    async handler(params, _context): Promise<ToolResult> {
      const channelId = params['channelId'] as string;

      if (!channelId || channelId.trim().length === 0) {
        return { status: 'error', error: 'channelId must not be empty' };
      }

      const result = await manager.restart(channelId.trim());

      // Determine success/failure from the result message
      const success = result.includes('successfully');
      return {
        status: success ? 'success' : 'error',
        data: success ? { message: result } : undefined,
        error: success ? undefined : result,
      };
    },
  };
}
