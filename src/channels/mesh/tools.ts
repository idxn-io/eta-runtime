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

import { writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import type { ToolDefinition, ToolContext } from '../../tools/types.js';
import type { MeshActions, TaskRequestPayload, TaskAcceptPayload } from './types.js';
import { connectToStream, type StreamConnection } from './stream-client.js';

/**
 * Binary extraction directory. Audio/binary results from mesh tasks
 * are written here so they never enter conversation context.
 */
const BINARY_DIR = join(tmpdir(), 'eta-mesh-binary');

/**
 * Walk an object tree and replace any `{ _binary: true, data: "...", contentType: "..." }`
 * nodes with `{ _file: "/path/to/file", contentType: "...", sizeBytes: N }`.
 *
 * This prevents base64 audio/binary from entering the conversation messages,
 * which would burn enormous token counts (700k+ for a single TTS result).
 */
function extractBinaryPayloads(obj: unknown, prefix: string): unknown {
  if (obj === null || obj === undefined || typeof obj !== 'object') return obj;
  if (Array.isArray(obj)) return obj.map((item, i) => extractBinaryPayloads(item, `${prefix}-${i}`));

  const record = obj as Record<string, unknown>;

  // Is this a binary node from the service handler?
  if (record._binary === true && typeof record.data === 'string') {
    if (!existsSync(BINARY_DIR)) {
      mkdirSync(BINARY_DIR, { recursive: true });
    }

    const contentType = (record.contentType as string) ?? 'application/octet-stream';
    const ext = contentType.startsWith('audio/wav') ? '.wav'
      : contentType.startsWith('audio/ogg') ? '.ogg'
      : contentType.startsWith('audio/mpeg') ? '.mp3'
      : contentType.startsWith('audio/') ? '.audio'
      : contentType === 'application/zip' ? '.zip'
      : '.bin';

    const filename = `${prefix}-${Date.now()}${ext}`;
    const filePath = join(BINARY_DIR, filename);

    const buf = Buffer.from(record.data as string, 'base64');
    writeFileSync(filePath, buf);

    return {
      _file: filePath,
      contentType,
      sizeBytes: buf.byteLength,
    };
  }

  // Recurse into nested objects
  const result: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(record)) {
    result[key] = extractBinaryPayloads(value, `${prefix}-${key}`);
  }
  return result;
}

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

        // Extract binary payloads (audio, zip, etc.) to temp files.
        // This prevents base64 data from entering conversation context.
        const cleanPayload = extractBinaryPayloads(
          reply.payload,
          `task-${taskPayload.taskId}`,
        );

        return {
          status: 'success',
          data: {
            taskStatus: reply.type,
            taskId: taskPayload.taskId,
            payload: cleanPayload,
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

  const meshStream: ToolDefinition = {
    name: 'mesh_stream',
    description: 'Start a streaming task with a mesh peer. Returns a stream connection for bidirectional communication.',
    parameters: {
      type: 'object',
      properties: {
        to: {
          type: 'string',
          description: 'Target peer ID',
        },
        taskType: {
          type: 'string', 
          description: 'Type of streaming task (e.g., "tts-stream", "stt-stream", "video-stream")',
        },
        description: {
          type: 'string',
          description: 'Human-readable description of the streaming task',
        },
        params: {
          type: 'object',
          description: 'Task-specific parameters including protocol and metadata',
        },
        protocol: {
          type: 'string',
          description: 'Stream protocol: "audio-pcm", "audio-opus", "text-chunks", "raw" (default: "raw")',
        },
        timeoutMs: {
          type: 'number',
          description: 'Connection timeout in milliseconds (default 30000)',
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
      const protocol = (execParams.protocol as string) ?? 'raw';
      const timeoutMs = (execParams.timeoutMs as number) ?? 30_000;

      // Add streaming metadata to params
      const streamingParams = {
        ...params,
        streaming: true,
        protocol,
      };

      const taskPayload: TaskRequestPayload = {
        taskId: `stream-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
        taskType,
        description,
        params: streamingParams,
        timeoutMs,
      };

      try {
        // Send task.request and wait for task.accept
        const reply = await mesh.request(
          { to, type: 'task.request', payload: taskPayload as unknown as Record<string, unknown> },
          timeoutMs,
        );

        if (reply.type === 'task.accept') {
          const acceptPayload = reply.payload as unknown as TaskAcceptPayload;
          
          if (!acceptPayload.stream) {
            return {
              status: 'error',
              error: 'task accepted but no stream endpoint provided',
            };
          }

          // Connect to the stream endpoint
          const streamConnection = await connectToStream(
            acceptPayload.stream.endpoint,
            { connectionTimeoutMs: timeoutMs }
          );

          return {
            status: 'success',
            data: {
              taskId: taskPayload.taskId,
              streamId: acceptPayload.stream.streamId,
              endpoint: acceptPayload.stream.endpoint,
              protocol: acceptPayload.stream.protocol,
              metadata: acceptPayload.stream.metadata,
              // Note: StreamConnection object is not serializable, so we can't return it directly
              // The caller will need to use mesh APIs to interact with the stream
              connected: streamConnection.connected,
            },
          };
        } else if (reply.type === 'task.failed') {
          return {
            status: 'error',
            error: `streaming task rejected: ${(reply.payload as any).error}`,
          };
        } else {
          return {
            status: 'error',
            error: `unexpected reply type: ${reply.type}`,
          };
        }
      } catch (err) {
        return {
          status: 'error',
          error: `streaming task '${taskPayload.taskId}' failed: ${(err as Error).message}`,
        };
      }
    },
  };

  return [meshPeers, meshSend, meshRequest, meshTask, meshStream];
}
