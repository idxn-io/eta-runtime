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
  InferenceRequestPayload,
} from './types.js';
import { MeshMessageEvent } from './events.js';
import { loadOrGenerateKeyPair, signChallenge, type MeshKeyPair } from './crypto.js';

// ─── Task Handler ─────────────────────────────────────────────────────────────

/**
 * Handler for incoming task/inference requests from the mesh.
 * Returns the result payload to send back to the requester.
 */
export type MeshTaskHandler = (
  taskType: string,
  params: Record<string, unknown>,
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

    console.log(`[mesh-spoke] task.request: ${payload.taskType} — "${payload.description}" (${payload.taskId})`);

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
      this.sendRaw({
        type: 'task.complete',
        to: msg.from,
        payload: {
          taskId: payload.taskId,
          result,
          durationMs,
        },
        replyTo: msg.id,
      });
      console.log(`[mesh-spoke] task.complete: ${payload.taskId} (${durationMs}ms)`);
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
