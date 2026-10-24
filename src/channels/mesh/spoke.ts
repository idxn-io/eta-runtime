/**
 * src/channels/mesh/spoke.ts
 *
 * MeshSpokePlugin — WebSocket client for Eta Mesh.
 *
 * Auth flow:
 *   1. Connect to hub
 *   2. Receive auth.challenge with nonce
 *   3. Sign nonce with our Ed25519 private key
 *   4. Send auth.response with peerId + pubkey + signature
 *   5. Hub verifies against trusted peers list
 *
 * If not yet trusted, can send peer.register to request access.
 */

import { randomUUID } from 'node:crypto';
import WebSocket from 'ws';
import type { EventBus } from '../../core/event-bus.js';
import type { MessageSendEvent } from '../../core/event-types.js';
import type { ChannelPlugin, ChannelCapabilities } from '../types.js';
import type {
  MeshSpokeConfig,
  MeshMessage,
  MeshActions,
  PeerInfo,
  AuthChallengePayload,
  TaskRequestPayload,
  TaskAcceptPayload,
  InferenceRequestPayload,
} from './types.js';
import { MeshMessageEvent } from './events.js';
import { isTaskMessage, listAllows } from './acl.js';
import { loadOrGenerateKeyPair, signChallenge, type MeshKeyPair } from './crypto.js';
import { EventEmitter } from 'node:events';
import { createStreamServer, type StreamServer } from './stream-server.js';
import type { StreamConnection } from './stream-client.js';
import { serveBinaryPayloads } from './binary-transfer.js';

// ─── Task Handler ─────────────────────────────────────────────────────────────

/**
 * Handler for incoming task/inference requests from the mesh.
 * Returns the result payload to send back to the requester.
 */
export type MeshTaskHandler = (
  taskType: string,
  params: Record<string, unknown>,
) => Promise<{ result: unknown; durationMs: number }>;

/**
 * Handler for incoming streaming task requests from the mesh.
 * Returns the result payload and handles bidirectional streaming.
 */
export type MeshStreamTaskHandler = (
  taskType: string,
  params: Record<string, unknown>,
  stream: StreamConnection,
) => Promise<{ result: unknown; durationMs: number }>;

export class MeshSpokePlugin implements ChannelPlugin, MeshActions {
  readonly id = 'mesh';

  private config: MeshSpokeConfig;
  private bus: EventBus | null = null;
  private ws: WebSocket | null = null;
  private keyPair: MeshKeyPair | null = null;
  private authenticated = false;
  private stopped = false;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectAttempt = 0;
  private pingTimer: ReturnType<typeof setInterval> | null = null;
  private hubLatencyMs?: number;
  private connectedAt?: number;
  private taskHandler: MeshTaskHandler | null = null;
  private streamTaskHandler: MeshStreamTaskHandler | null = null;
  private activeStreams = new Map<string, StreamServer>();
  private pendingReplies = new Map<string, {
    resolve: (msg: MeshMessage) => void;
    reject: (err: Error) => void;
    timer: ReturnType<typeof setTimeout>;
  }>();

  constructor(config: MeshSpokeConfig) {
    this.config = config;
  }

  /**
   * Register a handler for incoming task/inference requests.
   * Called by boot.ts to wire up the ModelRouter.
   */
  setTaskHandler(handler: MeshTaskHandler): void {
    this.taskHandler = handler;
  }

  /**
   * Register a handler for incoming streaming task requests.
   * Called by modules that support streaming (e.g., TTS, STT).
   */
  setStreamTaskHandler(handler: MeshStreamTaskHandler): void {
    this.streamTaskHandler = handler;
  }

  async start(bus: EventBus): Promise<void> {
    this.bus = bus;
    this.stopped = false;

    // Load or generate spoke keypair
    const { keyPair, generated } = loadOrGenerateKeyPair(this.config.keyPath);
    this.keyPair = keyPair;
    if (generated) {
      console.log(`[mesh-spoke] generated new Ed25519 keypair at ${this.config.keyPath}`);
    }
    console.log(`[mesh-spoke] public key: ${keyPair.publicKeyBase64}`);

    this.connect();

    // Don't block boot — wait briefly
    await new Promise<void>((resolve) => {
      const check = setInterval(() => {
        if (this.authenticated || this.stopped) { clearInterval(check); resolve(); }
      }, 100);
      setTimeout(() => { clearInterval(check); resolve(); }, 3000);
    });
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.reconnectTimer) { clearTimeout(this.reconnectTimer); this.reconnectTimer = null; }
    if (this.pingTimer) { clearInterval(this.pingTimer); this.pingTimer = null; }

    for (const [, pending] of this.pendingReplies) {
      pending.reject(new Error('spoke shutting down'));
      clearTimeout(pending.timer);
    }
    this.pendingReplies.clear();

    // Close active stream servers
    for (const [streamId, stream] of this.activeStreams) {
      console.log(`[mesh-spoke] closing stream ${streamId}`);
      await stream.close().catch(err => console.error(`failed to close stream ${streamId}:`, err));
    }
    this.activeStreams.clear();

    if (this.ws) { this.ws.close(1000, 'spoke shutting down'); this.ws = null; }
    this.authenticated = false;
    console.log('[mesh-spoke] stopped');
  }

  handleSend(_event: MessageSendEvent): Promise<void> { return Promise.resolve(); }

  capabilities(): ChannelCapabilities {
    return { reactions: false, inlineButtons: false, streaming: false, mediaTypes: [], formatting: 'plain' };
  }

  get meshActions(): MeshActions { return this; }

  // ── Connection ───────────────────────────────────────────────────────────

  private connect(): void {
    if (this.stopped) return;
    console.log(`[mesh-spoke] connecting to ${this.config.hubUrl}...`);

    try {
      this.ws = new WebSocket(this.config.hubUrl);
    } catch (err) {
      console.error('[mesh-spoke] failed to create WebSocket:', (err as Error).message);
      this.scheduleReconnect();
      return;
    }

    this.ws.on('open', () => {
      console.log('[mesh-spoke] connected — waiting for challenge');
      this.reconnectAttempt = 0;
    });

    this.ws.on('message', (data) => {
      try {
        const msg = JSON.parse(data.toString()) as MeshMessage;
        this.handleMessage(msg);
      } catch (err) {
        console.error('[mesh-spoke] failed to parse message:', err);
      }
    });

    this.ws.on('close', (code) => {
      this.authenticated = false;
      if (this.pingTimer) { clearInterval(this.pingTimer); this.pingTimer = null; }
      if (!this.stopped) {
        console.log(`[mesh-spoke] disconnected (code=${code}) — will reconnect`);
        this.scheduleReconnect();
      }
    });

    this.ws.on('error', (err) => {
      if ((err as NodeJS.ErrnoException).code !== 'ECONNREFUSED') {
        console.error('[mesh-spoke] WebSocket error:', err.message);
      }
    });
  }

  private scheduleReconnect(): void {
    if (this.stopped || this.reconnectTimer) return;
    const baseDelay = this.config.reconnectIntervalMs ?? 5000;
    const delay = Math.min(baseDelay * Math.pow(1.5, this.reconnectAttempt), 60_000);
    this.reconnectAttempt++;
    console.log(`[mesh-spoke] reconnecting in ${Math.round(delay)}ms (attempt ${this.reconnectAttempt})`);
    this.reconnectTimer = setTimeout(() => { this.reconnectTimer = null; this.connect(); }, delay);
  }

  // ── Message Handling ─────────────────────────────────────────────────────

  private handleMessage(msg: MeshMessage): void {
    // Step 2: Receive challenge, sign it, send response
    if (msg.type === 'auth.challenge') {
      const payload = msg.payload as unknown as AuthChallengePayload;
      if (!this.keyPair) {
        console.error('[mesh-spoke] no keypair loaded — cannot authenticate');
        return;
      }
      const signature = signChallenge(payload.challenge, this.keyPair.privateKeyPem);
      this.sendRaw({
        type: 'auth.response',
        to: 'hub',
        payload: {
          peerId: this.config.peerId,
          publicKey: this.keyPair.publicKeyBase64,
          signature,
          capabilities: this.config.capabilities,
        },
        replyTo: msg.id,
      });
      return;
    }

    if (msg.type === 'auth.ok') {
      this.authenticated = true;
      this.connectedAt = Date.now();
      console.log(`[mesh-spoke] authenticated as '${this.config.peerId}' (Ed25519)`);

      this.pingTimer = setInterval(() => {
        if (this.ws && this.ws.readyState === WebSocket.OPEN) {
          this.sendRaw({ type: 'ping', to: 'hub', payload: { t: Date.now() } });
        }
      }, 30_000);
      return;
    }

    if (msg.type === 'auth.fail') {
      const reason = (msg.payload as { reason?: string }).reason ?? 'unknown';
      console.error(`[mesh-spoke] auth failed: ${reason}`);
      // Don't reconnect on auth failure — key is wrong or we're not trusted
      this.stopped = true;
      return;
    }

    if (msg.type === 'peer.registered') {
      console.log('[mesh-spoke] registration request queued — awaiting operator approval');
      this.stopped = true; // Don't reconnect until approved
      return;
    }

    if (msg.type === 'pong') {
      const sentAt = (msg.payload as { t?: number }).t;
      if (sentAt) this.hubLatencyMs = Date.now() - sentAt;
      return;
    }

    if (msg.type === 'ping') {
      this.sendRaw({ type: 'pong', to: msg.from, payload: msg.payload, replyTo: msg.id });
      return;
    }

    // Pending reply resolution
    if (msg.replyTo && this.pendingReplies.has(msg.replyTo)) {
      const pending = this.pendingReplies.get(msg.replyTo)!;
      clearTimeout(pending.timer);
      this.pendingReplies.delete(msg.replyTo);
      pending.resolve(msg);
      return;
    }

    // ── Task ACL ─────────────────────────────────────────────────────────────
    // `from` is stamped by the hub with the authenticated sender's peer ID.
    if (isTaskMessage(msg.type) && !listAllows(this.config.acceptTasksFrom, msg.from)) {
      const taskId = (msg.payload as { taskId?: unknown } | undefined)?.taskId;
      console.warn(
        `[mesh-spoke] REJECTED ${msg.type} from '${msg.from}'` +
        (taskId ? ` (${String(taskId)})` : '') +
        ` — not in acceptTasksFrom [${(this.config.acceptTasksFrom ?? []).join(', ')}]`,
      );
      this.sendRaw({
        type: 'task.failed',
        to: msg.from,
        payload: {
          taskId,
          error: `task rejected: peer '${this.config.peerId}' does not accept tasks from '${msg.from}'`,
          rejected: true,
          durationMs: 0,
        },
        replyTo: msg.id,
      });
      return;
    }

    // ── Task / Inference request handling ────────────────────────────────────
    if (msg.type === 'task.request') {
      this.handleTaskRequest(msg);
      return;
    }

    if (msg.type === 'inference.request') {
      this.handleInferenceRequest(msg);
      return;
    }

    if (msg.type === 'status') {
      this.sendRaw({
        type: 'status',
        to: msg.from,
        payload: {
          peerId: this.config.peerId,
          authenticated: this.authenticated,
          capabilities: this.config.capabilities,
          hasTaskHandler: this.taskHandler !== null,
          uptimeMs: this.connectedAt ? Date.now() - this.connectedAt : 0,
        },
        replyTo: msg.id,
      });
      return;
    }

    // Emit unhandled to local event bus
    if (this.bus) {
      this.bus.emit(new MeshMessageEvent(
        msg.from, msg.to, msg.type, msg.payload,
        'mesh-spoke', undefined, msg,
      ));
    }
  }

  // ── Task Handling ───────────────────────────────────────────────────────

  private async handleTaskRequest(msg: MeshMessage): Promise<void> {
    const payload = msg.payload as unknown as TaskRequestPayload;
    const startTime = Date.now();

    // Guard against malformed payloads (e.g. mesh_send with wrong field names)
    if (!payload?.taskType || !payload?.taskId) {
      console.warn(`[mesh-spoke] ignoring malformed task.request — missing taskType or taskId`);
      return;
    }

    console.log(`[mesh-spoke] task.request: ${payload.taskType} — "${payload.description}" (${payload.taskId})`);

    // Check if this is a streaming task (taskType ends with '-stream' or has streaming: true in params)
    const isStreamingTask = payload.taskType.endsWith('-stream') || 
                           (payload.params?.streaming === true);

    if (isStreamingTask) {
      // Handle streaming task
      await this.handleStreamingTask(msg, payload, startTime);
      return;
    }

    // Handle regular task
    if (!this.taskHandler) {
      this.sendRaw({
        type: 'task.failed',
        to: msg.from,
        payload: {
          taskId: payload.taskId,
          error: 'no task handler registered on this spoke',
          durationMs: Date.now() - startTime,
        },
        replyTo: msg.id,
      });
      return;
    }

    try {
      const { result, durationMs } = await this.taskHandler(payload.taskType, payload.params);

      // Check for binary payloads in the result and serve them via stream
      // instead of encoding as base64 in the JSON envelope
      const spokeAddress = this.getSpokeAddress();
      const { result: cleanResult, servers } = await serveBinaryPayloads(result, spokeAddress);

      this.sendRaw({
        type: 'task.complete',
        to: msg.from,
        payload: {
          taskId: payload.taskId,
          result: cleanResult,
          durationMs,
        },
        replyTo: msg.id,
      });
      console.log(`[mesh-spoke] task.complete: ${payload.taskId} (${durationMs}ms, ${servers.length} binary transfers offered)`);
    } catch (err) {
      this.sendRaw({
        type: 'task.failed',
        to: msg.from,
        payload: {
          taskId: payload.taskId,
          error: (err as Error).message,
          durationMs: Date.now() - startTime,
        },
        replyTo: msg.id,
      });
      console.error(`[mesh-spoke] task.failed: ${payload.taskId} — ${(err as Error).message}`);
    }
  }

  private async handleStreamingTask(
    msg: MeshMessage, 
    payload: TaskRequestPayload, 
    startTime: number
  ): Promise<void> {
    if (!this.streamTaskHandler) {
      this.sendRaw({
        type: 'task.failed',
        to: msg.from,
        payload: {
          taskId: payload.taskId,
          error: 'no streaming task handler registered on this spoke',
          durationMs: Date.now() - startTime,
        },
        replyTo: msg.id,
      });
      return;
    }

    try {
      // Create ephemeral stream server
      const streamServer = await createStreamServer({
        connectionTimeoutMs: payload.timeoutMs ?? 30_000,
        bindAddress: '0.0.0.0', // Listen on all interfaces (WireGuard VPN)
      });
      
      // Track the stream
      this.activeStreams.set(streamServer.streamId, streamServer);
      
      // Clean up stream when it closes
      streamServer.on('close', () => {
        this.activeStreams.delete(streamServer.streamId);
      });

      // Determine the endpoint URL using spoke's advertised address
      const spokeAddr = this.getSpokeAddress();
      const endpoint = `ws://${spokeAddr}:${streamServer.port}/stream/${streamServer.streamId}`;
      
      // Send task.accept with stream offer
      const acceptPayload: TaskAcceptPayload = {
        taskId: payload.taskId,
        stream: {
          streamId: streamServer.streamId,
          taskId: payload.taskId,
          endpoint,
          protocol: (payload.params.protocol as string) ?? 'raw',
          metadata: payload.params.metadata as Record<string, unknown> ?? {},
        },
      };

      this.sendRaw({
        type: 'task.accept',
        to: msg.from,
        payload: acceptPayload as unknown as Record<string, unknown>,
        replyTo: msg.id,
      });

      console.log(`[mesh-spoke] streaming task accepted: ${payload.taskId} at ${endpoint}`);

      // Wait for client connection and handle the streaming task
      streamServer.on('connection', async (ws) => {
        console.log(`[mesh-spoke] client connected to stream ${streamServer.streamId}`);
        
        // Create a StreamConnection wrapper for the server-side WebSocket
        const streamConnection = this.createStreamConnectionFromWebSocket(ws);
        
        try {
          const { result, durationMs } = await this.streamTaskHandler!(
            payload.taskType,
            payload.params,
            streamConnection
          );
          
          // Send task.complete
          this.sendRaw({
            type: 'task.complete',
            to: msg.from,
            payload: {
              taskId: payload.taskId,
              result,
              durationMs,
            },
          });
          
          console.log(`[mesh-spoke] streaming task complete: ${payload.taskId} (${durationMs}ms)`);
        } catch (err) {
          // Send task.failed
          this.sendRaw({
            type: 'task.failed',
            to: msg.from,
            payload: {
              taskId: payload.taskId,
              error: (err as Error).message,
              durationMs: Date.now() - startTime,
            },
          });
          
          console.error(`[mesh-spoke] streaming task failed: ${payload.taskId} — ${(err as Error).message}`);
        } finally {
          // Close the stream server
          await streamServer.close();
        }
      });

      // Handle stream server errors
      streamServer.on('error', (err) => {
        console.error(`[mesh-spoke] stream server error for ${payload.taskId}:`, err);
        this.sendRaw({
          type: 'task.failed',
          to: msg.from,
          payload: {
            taskId: payload.taskId,
            error: `stream server error: ${err.message}`,
            durationMs: Date.now() - startTime,
          },
        });
      });

    } catch (err) {
      this.sendRaw({
        type: 'task.failed',
        to: msg.from,
        payload: {
          taskId: payload.taskId,
          error: `failed to create stream server: ${(err as Error).message}`,
          durationMs: Date.now() - startTime,
        },
        replyTo: msg.id,
      });
      console.error(`[mesh-spoke] failed to create stream for ${payload.taskId}:`, err);
    }
  }

  /**
   * Get this spoke's reachable address for binary transfer endpoints.
   * Uses config.advertiseAddress if set, otherwise falls back to the
   * WebSocket connection's local address.
   */
  private getSpokeAddress(): string {
    if (this.config.advertiseAddress) {
      return this.config.advertiseAddress;
    }
    // Fall back to the local address of the WebSocket connection
    // This is the spoke's IP from the perspective of the hub connection
    if (this.ws) {
      const localAddr = (this.ws as any)._socket?.localAddress;
      if (localAddr && localAddr !== '::' && localAddr !== '0.0.0.0') {
        return localAddr;
      }
    }
    // Last resort: use the hub's address (probably wrong for binary transfer
    // but better than nothing)
    const url = new URL(this.config.hubUrl);
    return url.hostname;
  }

  /**
   * Wrap a server-side WebSocket into a StreamConnection interface.
   * Routes WS events through EventEmitter so stream task handlers
   * get a uniform API regardless of client vs server side.
   */
  private createStreamConnectionFromWebSocket(ws: WebSocket): StreamConnection {
    const emitter = new EventEmitter() as StreamConnection;

    // Wire properties
    Object.defineProperty(emitter, 'connected', {
      get: () => ws.readyState === WebSocket.OPEN,
    });
    Object.defineProperty(emitter, 'endpoint', { value: 'server-side' });

    // Wire send methods
    emitter.sendBinary = (data: Buffer): boolean => {
      if (ws.readyState !== WebSocket.OPEN) return false;
      ws.send(data);
      return true;
    };

    emitter.sendControl = (data: 'start' | 'stop' | 'end'): boolean => {
      if (ws.readyState !== WebSocket.OPEN) return false;
      ws.send(JSON.stringify({ type: 'control', data }));
      return true;
    };

    emitter.sendText = (data: string, seq?: number): boolean => {
      if (ws.readyState !== WebSocket.OPEN) return false;
      ws.send(JSON.stringify({ type: 'text', data, seq }));
      return true;
    };

    emitter.close = (): void => {
      ws.close(1000, 'task complete');
    };

    // Forward WS messages as typed events
    ws.on('message', (raw, isBinary) => {
      if (isBinary) {
        emitter.emit('frame', raw);
      } else {
        try {
          const frame = JSON.parse(raw.toString());
          emitter.emit('frame', frame);
          if (frame.type === 'control') emitter.emit('control', frame.data);
          if (frame.type === 'text') emitter.emit('text', frame.data, frame.seq);
        } catch { /* ignore parse errors */ }
      }
    });

    ws.on('close', (code, reason) => emitter.emit('close', code, reason.toString()));
    ws.on('error', (err) => emitter.emit('error', err));

    return emitter;
  }

  private async handleInferenceRequest(msg: MeshMessage): Promise<void> {
    const payload = msg.payload as unknown as InferenceRequestPayload;
    const startTime = Date.now();

    console.log(`[mesh-spoke] inference.request from ${msg.from} (model: ${payload.model ?? 'default'})`);

    if (!this.taskHandler) {
      this.sendRaw({
        type: 'task.failed',
        to: msg.from,
        payload: {
          error: 'no task handler registered on this spoke',
          durationMs: Date.now() - startTime,
        },
        replyTo: msg.id,
      });
      return;
    }

    try {
      // Route inference through the generic task handler with type 'inference'
      const { result, durationMs } = await this.taskHandler('inference', payload as unknown as Record<string, unknown>);
      this.sendRaw({
        type: 'inference.result',
        to: msg.from,
        payload: result as Record<string, unknown>,
        replyTo: msg.id,
      });
      console.log(`[mesh-spoke] inference.result sent (${durationMs}ms)`);
    } catch (err) {
      this.sendRaw({
        type: 'task.failed',
        to: msg.from,
        payload: {
          error: (err as Error).message,
          durationMs: Date.now() - startTime,
        },
        replyTo: msg.id,
      });
      console.error(`[mesh-spoke] inference.failed — ${(err as Error).message}`);
    }
  }

  // ── MeshActions Implementation ───────────────────────────────────────────

  async send(msg: Omit<MeshMessage, 'id' | 'timestamp' | 'from'>): Promise<void> {
    if (!this.authenticated || !this.ws || this.ws.readyState !== WebSocket.OPEN) {
      throw new Error('mesh spoke not connected');
    }
    this.sendRaw(msg);
  }

  async request(
    msg: Omit<MeshMessage, 'id' | 'timestamp' | 'from'>,
    timeoutMs = 30_000,
  ): Promise<MeshMessage> {
    if (!this.authenticated || !this.ws || this.ws.readyState !== WebSocket.OPEN) {
      throw new Error('mesh spoke not connected');
    }

    const fullMsg: MeshMessage = {
      id: randomUUID(),
      from: this.config.peerId,
      timestamp: Date.now(),
      ...msg,
    };

    return new Promise<MeshMessage>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingReplies.delete(fullMsg.id);
        reject(new Error(`mesh request timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      this.pendingReplies.set(fullMsg.id, { resolve, reject, timer });
      this.ws!.send(JSON.stringify(fullMsg));
    });
  }

  peers(): PeerInfo[] {
    if (!this.authenticated) return [];
    return [{
      id: 'hub',
      capabilities: [],
      connectedAt: this.connectedAt ?? 0,
      lastSeen: Date.now(),
      latencyMs: this.hubLatencyMs,
    }];
  }

  isConnected(peerId: string): boolean {
    if (peerId === 'hub') return this.authenticated;
    return false;
  }

  // ── Helpers ──────────────────────────────────────────────────────────────

  private sendRaw(partial: Omit<MeshMessage, 'id' | 'timestamp' | 'from'>): void {
    const msg: MeshMessage = {
      id: randomUUID(),
      from: this.config.peerId,
      timestamp: Date.now(),
      ...partial,
    };
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify(msg));
    }
  }
}
