/**
 * src/channels/mesh/tools.ts
 *
 * Core tools for Eta Mesh — lets the agent interact with the mesh
 * via normal tool calls.
 *
 * Tools:
 *   mesh_peers   — list connected peers and their capabilities
 *   mesh_send    — send a typed message to a peer
 *   mesh_request — send a message and wait for a reply
 *   mesh_task    — delegate a task to a peer and wait for completion
 */

import type { ToolDefinition, ToolContext } from '../../tools/types.js';
import type { MeshActions, TaskRequestPayload } from './types.js';

export function createMeshTools(
  getMeshActions: () => MeshActions | null,
): ToolDefinition[] {
  const meshPeers: ToolDefinition = {
    name: 'mesh_peers',
    description: 'List connected Eta Mesh peers and their capabilities, latency, and connection status.',
    parameters: {
      type: 'object',
      properties: {},
      required: [],
    },
    handler: async () => {
      const mesh = getMeshActions();
      if (!mesh) return { status: 'error', error: 'mesh not available' };

      const peers = mesh.peers();
      return {
        status: 'success',
        data: {
          peers: peers.map((p) => ({
            id: p.id,
            capabilities: p.capabilities,
            connectedAt: new Date(p.connectedAt).toISOString(),
            lastSeen: new Date(p.lastSeen).toISOString(),
            latencyMs: p.latencyMs ?? 'unknown',
          })),
        },
      };
    },
  };

  const meshSend: ToolDefinition = {
    name: 'mesh_send',
    description: 'Send a typed message to a mesh peer. Fire-and-forget — does not wait for a reply.',
    parameters: {
      type: 'object',
      properties: {
        to: {
          type: 'string',
          description: 'Target peer ID (or "*" for broadcast)',
        },
        type: {
          type: 'string',
          description: 'Message type (e.g., "task.request", "inference.request", "status")',
        },
        payload: {
          type: 'object',
          description: 'Message payload (type-specific)',
        },
      },
      required: ['to', 'type', 'payload'],
    },
    handler: async (params: Record<string, unknown>) => {
      const mesh = getMeshActions();
      if (!mesh) return { status: 'error', error: 'mesh not available' };

      const to = params.to as string;
      const type = params.type as string;
      const payload = (params.payload as Record<string, unknown>) ?? {};

      if (!mesh.isConnected(to) && to !== '*') {
        return { status: 'error', error: `peer '${to}' not connected` };
      }

      try {
        await mesh.send({ to, type: type as any, payload });
        return { status: 'success', data: { sent: true, to, type } };
      } catch (err) {
        return { status: 'error', error: (err as Error).message };
      }
    },
  };

  const meshRequest: ToolDefinition = {
    name: 'mesh_request',
    description: 'Send a message to a mesh peer and wait for a reply. Returns the reply payload.',
    parameters: {
      type: 'object',
      properties: {
        to: {
          type: 'string',
          description: 'Target peer ID',
        },
        type: {
          type: 'string',
          description: 'Message type',
        },
        payload: {
          type: 'object',
          description: 'Message payload',
        },
        timeoutMs: {
          type: 'number',
          description: 'Timeout in milliseconds (default 30000)',
        },
      },
      required: ['to', 'type', 'payload'],
    },
    handler: async (params: Record<string, unknown>) => {
      const mesh = getMeshActions();
      if (!mesh) return { status: 'error', error: 'mesh not available' };

      const to = params.to as string;
      const type = params.type as string;
      const payload = (params.payload as Record<string, unknown>) ?? {};
      const timeoutMs = (params.timeoutMs as number) ?? 30_000;

      try {
        const reply = await mesh.request({ to, type: type as any, payload }, timeoutMs);
        return {
          status: 'success',
          data: {
            type: reply.type,
            from: reply.from,
            payload: reply.payload,
          },
        };
      } catch (err) {
        return { status: 'error', error: (err as Error).message };
      }
    },
  };

  const meshTask: ToolDefinition = {
    name: 'mesh_task',
    description: 'Delegate a task to a mesh peer and wait for completion. The peer runs the task and returns results.',
    parameters: {
      type: 'object',
      properties: {
        to: {
          type: 'string',
          description: 'Target peer ID',
        },
        taskType: {
          type: 'string',
          description: 'Type of task (e.g., "inference", "training", "script")',
        },
        description: {
          type: 'string',
          description: 'Human-readable description of the task',
        },
        params: {
          type: 'object',
          description: 'Task-specific parameters',
        },
        timeoutMs: {
          type: 'number',
          description: 'Timeout in milliseconds (default 300000 = 5 minutes)',
        },
      },
      required: ['to', 'taskType', 'description', 'params'],
    },
    handler: async (execParams: Record<string, unknown>) => {
      const mesh = getMeshActions();
      if (!mesh) return { status: 'error', error: 'mesh not available' };

      const to = execParams.to as string;
      const taskType = execParams.taskType as string;
      const description = execParams.description as string;
      const params = (execParams.params as Record<string, unknown>) ?? {};
      const timeoutMs = (execParams.timeoutMs as number) ?? 300_000;

      const taskPayload: TaskRequestPayload = {
        taskId: `task-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
        taskType,
        description,
        params,
        timeoutMs,
      };

      try {
        const reply = await mesh.request(
          { to, type: 'task.request', payload: taskPayload as unknown as Record<string, unknown> },
          timeoutMs,
        );

        return {
          status: 'success',
          data: {
            taskStatus: reply.type,
            taskId: taskPayload.taskId,
            payload: reply.payload,
          },
        };
      } catch (err) {
        return {
          status: 'error',
          error: `task '${taskPayload.taskId}' failed: ${(err as Error).message}`,
        };
      }
    },
  };

  return [meshPeers, meshSend, meshRequest, meshTask];
}
