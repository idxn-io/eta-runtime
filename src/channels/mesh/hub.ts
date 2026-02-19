/**
 * src/channels/mesh/hub.ts
 *
 * MeshHubPlugin — WebSocket server for Eta Mesh.
 *
 * Runs on the always-on local instance. Accepts connections from spoke
 * instances (e.g., RunPod GPU workers), authenticates them via shared
 * secret, and routes typed messages between peers and the local event bus.
 *
 * This is a ChannelPlugin but unlike Telegram/Browser, it does NOT create
 * normal chat sessions. Mesh messages are routed to MeshMessageEvent on
 * the event bus, which modules and tools can subscribe to. The plugin
 * also exposes MeshActions for proactive outbound messaging.
 */

import { randomUUID } from 'node:crypto';
import { WebSocketServer, WebSocket } from 'ws';
import type { EventBus } from '../../core/event-bus.js';
import type { MessageSendEvent } from '../../core/event-types.js';
import type { ChannelPlugin, ChannelCapabilities } from '../types.js';
import type {
  MeshHubConfig,
  MeshMessage,
  MeshActions,
  PeerInfo,
  AuthPayload,
} from './types.js';
import { MeshMessageEvent } from './events.js';

// ─── Connected Peer ────────────────────────────────────────────────────────────

interface ConnectedPeer {
  id: string;
  ws: WebSocket;
  capabilities: string[];
  connectedAt: number;
  lastSeen: number;
  latencyMs?: number;
  authenticated: boolean;
  pingTimer?: ReturnType<typeof setInterval>;
}

// ─── MeshHubPlugin ─────────────────────────────────────────────────────────────

export class MeshHubPlugin implements ChannelPlugin, MeshActions {
  readonly id = 'mesh';

  private config: MeshHubConfig;
  private bus: EventBus | null = null;
  private wss: WebSocketServer | null = null;
  private connectedPeers = new Map<string, ConnectedPeer>();
  private pendingReplies = new Map<string, {
    resolve: (msg: MeshMessage) => void;
    reject: (err: Error) => void;
    timer: ReturnType<typeof setTimeout>;
  }>();

  constructor(config: MeshHubConfig) {
    this.config = config;
  }

  // ── ChannelPlugin lifecycle ──────────────────────────────────────────────

  async start(bus: EventBus): Promise<void> {
    this.bus = bus;

    this.wss = new WebSocketServer({
      port: this.config.port,
      host: this.config.bindAddress,
    });

    this.wss.on('connection', (ws, req) => {
      const remoteAddr = req.socket.remoteAddress ?? 'unknown';
      console.log(`[mesh-hub] incoming connection from ${remoteAddr}`);

      // Unauthenticated peer — must send auth within 5s
      const tempId = `pending-${randomUUID().slice(0, 8)}`;
      const peer: ConnectedPeer = {
        id: tempId,
        ws,
        capabilities: [],
        connectedAt: Date.now(),
        lastSeen: Date.now(),
        authenticated: false,
      };

      // Auth timeout
      const authTimeout = setTimeout(() => {
        if (!peer.authenticated) {
          console.warn(`[mesh-hub] auth timeout for ${remoteAddr} — disconnecting`);
          this.sendTo(ws, {
            type: 'auth.fail',
            to: tempId,
            payload: { reason: 'auth timeout' },
          });
          ws.close(4001, 'auth timeout');
        }
      }, 5000);

      ws.on('message', (data) => {
        try {
          const msg = JSON.parse(data.toString()) as MeshMessage;
          peer.lastSeen = Date.now();

          if (!peer.authenticated) {
            // First message must be auth
            if (msg.type === 'auth') {
              clearTimeout(authTimeout);
              this.handleAuth(peer, msg);
            } else {
              this.sendTo(ws, {
                type: 'auth.fail',
                to: tempId,
                payload: { reason: 'must authenticate first' },
              });
              ws.close(4002, 'unauthenticated');
            }
            return;
          }

          this.handleMessage(peer, msg);
        } catch (err) {
          console.error(`[mesh-hub] failed to parse message from ${peer.id}:`, err);
        }
      });

      ws.on('close', (code, reason) => {
        clearTimeout(authTimeout);
        if (peer.pingTimer) clearInterval(peer.pingTimer);
        if (peer.authenticated) {
          this.connectedPeers.delete(peer.id);
          console.log(`[mesh-hub] peer '${peer.id}' disconnected (code=${code})`);
        }
      });

      ws.on('error', (err) => {
        console.error(`[mesh-hub] WebSocket error for ${peer.id}:`, err.message);
      });
    });

    this.wss.on('error', (err) => {
      console.error('[mesh-hub] server error:', err.message);
    });

    await new Promise<void>((resolve) => {
      this.wss!.on('listening', () => {
        console.log(`[mesh-hub] listening on ${this.config.bindAddress}:${this.config.port}`);
        resolve();
      });
    });
  }

  async stop(): Promise<void> {
    // Clear all ping timers
    for (const peer of this.connectedPeers.values()) {
      if (peer.pingTimer) clearInterval(peer.pingTimer);
      peer.ws.close(1001, 'hub shutting down');
    }
    this.connectedPeers.clear();

    // Clear pending replies
    for (const [id, pending] of this.pendingReplies) {
      pending.reject(new Error('hub shutting down'));
      clearTimeout(pending.timer);
    }
    this.pendingReplies.clear();

    if (this.wss) {
      await new Promise<void>((resolve) => {
        this.wss!.close(() => resolve());
      });
      this.wss = null;
    }

    console.log('[mesh-hub] stopped');
  }

  handleSend(_event: MessageSendEvent): Promise<void> {
    // Mesh doesn't use the normal message send flow.
    // Messages go through MeshActions instead.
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
   * Mesh uses structured typed messages, not chat-style send.
   * Access via `(plugin as MeshHubPlugin).meshActions` or cast.
   */
  get meshActions(): MeshActions {
    return this;
  }

  // ── Auth ─────────────────────────────────────────────────────────────────

  private handleAuth(peer: ConnectedPeer, msg: MeshMessage): void {
    const payload = msg.payload as unknown as AuthPayload;

    if (payload.secret !== this.config.secret) {
      console.warn(`[mesh-hub] auth failed for '${payload.peerId}' — bad secret`);
      this.sendTo(peer.ws, {
        type: 'auth.fail',
        to: payload.peerId,
        payload: { reason: 'invalid secret' },
      });
      peer.ws.close(4003, 'auth failed');
      return;
    }

    // Check if peer ID is in allowed list (if configured)
    if (this.config.peers && !(payload.peerId in this.config.peers)) {
      console.warn(`[mesh-hub] auth failed for '${payload.peerId}' — unknown peer`);
      this.sendTo(peer.ws, {
        type: 'auth.fail',
        to: payload.peerId,
        payload: { reason: 'unknown peer ID' },
      });
      peer.ws.close(4004, 'unknown peer');
      return;
    }

    // Disconnect existing connection with same peer ID (reconnect)
    const existing = this.connectedPeers.get(payload.peerId);
    if (existing) {
      console.log(`[mesh-hub] peer '${payload.peerId}' reconnecting — closing old connection`);
      if (existing.pingTimer) clearInterval(existing.pingTimer);
      existing.ws.close(4005, 'superseded');
      this.connectedPeers.delete(payload.peerId);
    }

    peer.id = payload.peerId;
    peer.capabilities = payload.capabilities ?? [];
    peer.authenticated = true;

    this.connectedPeers.set(peer.id, peer);

    // Start keepalive ping every 30s
    peer.pingTimer = setInterval(() => {
      if (peer.ws.readyState === WebSocket.OPEN) {
        const pingTime = Date.now();
        this.sendTo(peer.ws, { type: 'ping', to: peer.id, payload: { t: pingTime } });
      }
    }, 30_000);

    this.sendTo(peer.ws, {
      type: 'auth.ok',
      to: peer.id,
      payload: { assignedPeerId: peer.id },
      replyTo: msg.id,
    });

    console.log(`[mesh-hub] peer '${peer.id}' authenticated — capabilities: [${peer.capabilities.join(', ')}]`);

    // Emit to event bus
    if (this.bus) {
      this.bus.emit(new MeshMessageEvent(
        'hub',
        peer.id,
        'peer.connected',
        { peerId: peer.id, capabilities: peer.capabilities },
        'mesh-hub',
      ));
    }
  }

  // ── Message Routing ──────────────────────────────────────────────────────

  private handleMessage(peer: ConnectedPeer, msg: MeshMessage): void {
    // Handle pong (keepalive response)
    if (msg.type === 'pong') {
      const sentAt = (msg.payload as { t?: number }).t;
      if (sentAt) {
        peer.latencyMs = Date.now() - sentAt;
      }
      return;
    }

    // Handle ping from spoke
    if (msg.type === 'ping') {
      this.sendTo(peer.ws, {
        type: 'pong',
        to: peer.id,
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

    // Route to specific peer if addressed
    if (msg.to !== '*' && msg.to !== this.config.peerId) {
      const target = this.connectedPeers.get(msg.to);
      if (target && target.ws.readyState === WebSocket.OPEN) {
        target.ws.send(JSON.stringify(msg));
      } else {
        console.warn(`[mesh-hub] cannot route message to '${msg.to}' — not connected`);
      }
      return;
    }

    // Emit to local event bus
    if (this.bus) {
      this.bus.emit(new MeshMessageEvent(
        peer.id,
        msg.to,
        msg.type,
        msg.payload,
        'mesh-hub',
        undefined,
        msg,
      ));
    }
  }

  // ── MeshActions Implementation ───────────────────────────────────────────

  async send(msg: Omit<MeshMessage, 'id' | 'timestamp' | 'from'>): Promise<void> {
    const fullMsg: MeshMessage = {
      id: randomUUID(),
      from: this.config.peerId,
      timestamp: Date.now(),
      ...msg,
    };

    if (msg.to === '*') {
      // Broadcast to all peers
      for (const peer of this.connectedPeers.values()) {
        if (peer.ws.readyState === WebSocket.OPEN) {
          peer.ws.send(JSON.stringify(fullMsg));
        }
      }
    } else {
      const peer = this.connectedPeers.get(msg.to);
      if (!peer || peer.ws.readyState !== WebSocket.OPEN) {
        throw new Error(`peer '${msg.to}' not connected`);
      }
      peer.ws.send(JSON.stringify(fullMsg));
    }
  }

  async request(
    msg: Omit<MeshMessage, 'id' | 'timestamp' | 'from'>,
    timeoutMs = 30_000,
  ): Promise<MeshMessage> {
    const fullMsg: MeshMessage = {
      id: randomUUID(),
      from: this.config.peerId,
      timestamp: Date.now(),
      ...msg,
    };

    const peer = this.connectedPeers.get(msg.to);
    if (!peer || peer.ws.readyState !== WebSocket.OPEN) {
      throw new Error(`peer '${msg.to}' not connected`);
    }

    return new Promise<MeshMessage>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingReplies.delete(fullMsg.id);
        reject(new Error(`mesh request to '${msg.to}' timed out after ${timeoutMs}ms`));
      }, timeoutMs);

      this.pendingReplies.set(fullMsg.id, { resolve, reject, timer });
      peer.ws.send(JSON.stringify(fullMsg));
    });
  }

  peers(): PeerInfo[] {
    return Array.from(this.connectedPeers.values()).map((p) => ({
      id: p.id,
      capabilities: p.capabilities,
      connectedAt: p.connectedAt,
      lastSeen: p.lastSeen,
      latencyMs: p.latencyMs,
    }));
  }

  isConnected(peerId: string): boolean {
    const peer = this.connectedPeers.get(peerId);
    return peer != null && peer.ws.readyState === WebSocket.OPEN;
  }

  // ── Helpers ──────────────────────────────────────────────────────────────

  private sendTo(
    ws: WebSocket,
    partial: Omit<MeshMessage, 'id' | 'timestamp' | 'from'>,
  ): void {
    const msg: MeshMessage = {
      id: randomUUID(),
      from: this.config.peerId,
      timestamp: Date.now(),
      ...partial,
    };
    if (ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(msg));
    }
  }
}
