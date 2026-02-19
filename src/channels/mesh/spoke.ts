/**
 * src/channels/mesh/spoke.ts
 *
 * MeshSpokePlugin — WebSocket client for Eta Mesh.
 *
 * Runs on remote instances (e.g., RunPod GPU workers). Connects to the
 * hub, authenticates, and processes incoming messages. Auto-reconnects
 * with exponential backoff on disconnect.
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
} from './types.js';
import { MeshMessageEvent } from './events.js';

export class MeshSpokePlugin implements ChannelPlugin, MeshActions {
  readonly id = 'mesh';

  private config: MeshSpokeConfig;
  private bus: EventBus | null = null;
  private ws: WebSocket | null = null;
  private authenticated = false;
  private stopped = false;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectAttempt = 0;
  private pingTimer: ReturnType<typeof setInterval> | null = null;
  private hubLatencyMs?: number;
  private connectedAt?: number;
  private pendingReplies = new Map<string, {
    resolve: (msg: MeshMessage) => void;
    reject: (err: Error) => void;
    timer: ReturnType<typeof setTimeout>;
  }>();

  constructor(config: MeshSpokeConfig) {
    this.config = config;
  }

  // ── ChannelPlugin lifecycle ──────────────────────────────────────────────

  async start(bus: EventBus): Promise<void> {
    this.bus = bus;
    this.stopped = false;
    this.connect();

    // Don't block boot — connection is async with reconnect
    // Wait briefly for initial connection, but don't fail if it doesn't happen
    await new Promise<void>((resolve) => {
      const check = setInterval(() => {
        if (this.authenticated || this.stopped) {
          clearInterval(check);
          resolve();
        }
      }, 100);
      // Don't wait more than 3s on boot
      setTimeout(() => {
        clearInterval(check);
        resolve();
      }, 3000);
    });
  }

  async stop(): Promise<void> {
    this.stopped = true;

    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.pingTimer) {
      clearInterval(this.pingTimer);
      this.pingTimer = null;
    }

    // Clear pending replies
    for (const [, pending] of this.pendingReplies) {
      pending.reject(new Error('spoke shutting down'));
      clearTimeout(pending.timer);
    }
    this.pendingReplies.clear();

    if (this.ws) {
      this.ws.close(1000, 'spoke shutting down');
      this.ws = null;
    }

    this.authenticated = false;
    console.log('[mesh-spoke] stopped');
  }

  handleSend(_event: MessageSendEvent): Promise<void> {
    return Promise.resolve();
  }

  capabilities(): ChannelCapabilities {
    return {
      reactions: false,
      inlineButtons: false,
      streaming: false,
      mediaTypes: [],
      formatting: 'plain',
    };
  }

  /**
   * Mesh actions — NOT the same as ChannelActions.
   * Access via `(plugin as MeshSpokePlugin).meshActions` or cast.
   */
  get meshActions(): MeshActions {
    return this;
  }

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
      console.log('[mesh-spoke] connected — sending auth');
      this.reconnectAttempt = 0;

      // Send auth
      this.sendRaw({
        type: 'auth',
        to: 'hub',
        payload: {
          peerId: this.config.peerId,
          secret: this.config.secret,
          capabilities: this.config.capabilities,
        },
      });
    });

    this.ws.on('message', (data) => {
      try {
        const msg = JSON.parse(data.toString()) as MeshMessage;
        this.handleMessage(msg);
      } catch (err) {
        console.error('[mesh-spoke] failed to parse message:', err);
      }
    });

    this.ws.on('close', (code, reason) => {
      const wasAuthenticated = this.authenticated;
      this.authenticated = false;

      if (this.pingTimer) {
        clearInterval(this.pingTimer);
        this.pingTimer = null;
      }

      if (!this.stopped) {
        console.log(`[mesh-spoke] disconnected (code=${code}) — will reconnect`);
        this.scheduleReconnect();
      }
    });

    this.ws.on('error', (err) => {
      // Don't log ECONNREFUSED spam during reconnect attempts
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

    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, delay);
  }

  // ── Message Handling ─────────────────────────────────────────────────────

  private handleMessage(msg: MeshMessage): void {
    if (msg.type === 'auth.ok') {
      this.authenticated = true;
      this.connectedAt = Date.now();
      console.log(`[mesh-spoke] authenticated as '${this.config.peerId}'`);

      // Start keepalive
      this.pingTimer = setInterval(() => {
        if (this.ws && this.ws.readyState === WebSocket.OPEN) {
          this.sendRaw({ type: 'ping', to: 'hub', payload: { t: Date.now() } });
        }
      }, 30_000);
      return;
    }

    if (msg.type === 'auth.fail') {
      console.error(`[mesh-spoke] auth failed: ${(msg.payload as { reason?: string }).reason}`);
      this.stopped = true; // Don't reconnect on auth failure
      return;
    }

    if (msg.type === 'pong') {
      const sentAt = (msg.payload as { t?: number }).t;
      if (sentAt) {
        this.hubLatencyMs = Date.now() - sentAt;
      }
      return;
    }

    if (msg.type === 'ping') {
      this.sendRaw({
        type: 'pong',
        to: msg.from,
        payload: msg.payload,
        replyTo: msg.id,
      });
      return;
    }

    // Check for pending reply resolution
    if (msg.replyTo && this.pendingReplies.has(msg.replyTo)) {
      const pending = this.pendingReplies.get(msg.replyTo)!;
      clearTimeout(pending.timer);
      this.pendingReplies.delete(msg.replyTo);
      pending.resolve(msg);
      return;
    }

    // Emit to local event bus
    if (this.bus) {
      this.bus.emit(new MeshMessageEvent(
        msg.from,
        msg.to,
        msg.type,
        msg.payload,
        'mesh-spoke',
        undefined,
        msg,
      ));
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
    // Spoke only knows about the hub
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
    return false; // Spoke can't see other spokes directly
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
