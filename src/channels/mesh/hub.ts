/**
 * src/channels/mesh/hub.ts
 *
 * MeshHubPlugin — WebSocket server for Eta Mesh.
 *
 * Auth flow (Ed25519 challenge-response):
 *   1. Spoke connects via WebSocket
 *   2. Hub sends auth.challenge with random nonce
 *   3. Spoke signs nonce with its private key, sends auth.response
 *   4. Hub verifies signature against trusted peers list
 *   5. If unknown peer and registration enabled, queues for approval
 *
 * Threat model:
 * - Spoke keys are ephemeral (cloud containers are untrusted after shutdown)
 * - Hub key is root of trust (never leaves INFINITY-COMPLEX)
 * - Compromised spoke key only grants that spoke's capability scope
 * - Revocation = remove from trusted peers
 */

import { randomUUID } from 'node:crypto';
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { WebSocketServer, WebSocket } from 'ws';
import type { EventBus } from '../../core/event-bus.js';
import type { MessageSendEvent } from '../../core/event-types.js';
import type { ChannelPlugin, ChannelCapabilities } from '../types.js';
import type {
  MeshHubConfig,
  MeshMessage,
  MeshActions,
  PeerInfo,
  TrustedPeer,
  PendingRegistration,
  AuthResponsePayload,
  PeerRegisterPayload,
} from './types.js';
import { MeshMessageEvent } from './events.js';
import { isTaskMessage, checkTaskRoute } from './acl.js';
import {
  loadOrGenerateKeyPair,
  generateChallenge,
  verifyChallenge,
  type MeshKeyPair,
} from './crypto.js';

// ─── Connected Peer ────────────────────────────────────────────────────────────

interface ConnectedPeer {
  id: string;
  ws: WebSocket;
  capabilities: string[];
  connectedAt: number;
  lastSeen: number;
  latencyMs?: number;
  authenticated: boolean;
  /** Pending challenge for unauthenticated connections */
  pendingChallenge?: string;
  pingTimer?: ReturnType<typeof setInterval>;
}

// ─── MeshHubPlugin ─────────────────────────────────────────────────────────────

export class MeshHubPlugin implements ChannelPlugin, MeshActions {
  readonly id = 'mesh';

  private config: MeshHubConfig;
  private bus: EventBus | null = null;
  private wss: WebSocketServer | null = null;
  private keyPair: MeshKeyPair | null = null;
  private connectedPeers = new Map<string, ConnectedPeer>();
  private pendingReplies = new Map<string, {
    resolve: (msg: MeshMessage) => void;
    reject: (err: Error) => void;
    timer: ReturnType<typeof setTimeout>;
  }>();
  private trustedPeers: Map<string, TrustedPeer>;
  private _pendingRegistrations = new Map<string, PendingRegistration>();

  constructor(config: MeshHubConfig) {
    this.config = config;
    this.trustedPeers = new Map(Object.entries(config.trustedPeers ?? {}));

    // Load persisted trusted peers if path configured
    if (config.trustedPeersPath && existsSync(config.trustedPeersPath)) {
      try {
        const saved = JSON.parse(readFileSync(config.trustedPeersPath, 'utf-8'));
        for (const [id, peer] of Object.entries(saved)) {
          if (!this.trustedPeers.has(id)) {
            this.trustedPeers.set(id, peer as TrustedPeer);
          }
        }
      } catch (err) {
        console.warn('[mesh-hub] failed to load trusted peers file:', (err as Error).message);
      }
    }
  }

  /** Pending peer registrations awaiting operator approval */
  get pendingRegistrations(): PendingRegistration[] {
    return Array.from(this._pendingRegistrations.values());
  }

  // ── ChannelPlugin lifecycle ──────────────────────────────────────────────

  async start(bus: EventBus): Promise<void> {
    this.bus = bus;

    // Load or generate hub keypair
    const { keyPair, generated } = loadOrGenerateKeyPair(this.config.keyPath);
    this.keyPair = keyPair;
    if (generated) {
      console.log(`[mesh-hub] generated new Ed25519 keypair at ${this.config.keyPath}`);
    }
    console.log(`[mesh-hub] hub public key: ${keyPair.publicKeyBase64}`);

    this.wss = new WebSocketServer({
      port: this.config.port,
      host: this.config.bindAddress,
    });

    this.wss.on('connection', (ws, req) => {
      const remoteAddr = req.socket.remoteAddress ?? 'unknown';
      console.log(`[mesh-hub] incoming connection from ${remoteAddr}`);

      const tempId = `pending-${randomUUID().slice(0, 8)}`;
      const challenge = generateChallenge();

      const peer: ConnectedPeer = {
        id: tempId,
        ws,
        capabilities: [],
        connectedAt: Date.now(),
        lastSeen: Date.now(),
        authenticated: false,
        pendingChallenge: challenge,
      };

      // Send challenge immediately
      this.sendTo(ws, {
        type: 'auth.challenge',
        to: tempId,
        payload: { challenge },
      });

      // Auth timeout — 10s to respond to challenge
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
      }, 10_000);

      ws.on('message', (data) => {
        try {
          const msg = JSON.parse(data.toString()) as MeshMessage;
          peer.lastSeen = Date.now();

          if (!peer.authenticated) {
            if (msg.type === 'auth.response') {
              clearTimeout(authTimeout);
              this.handleAuthResponse(peer, msg, remoteAddr);
            } else if (msg.type === 'peer.register') {
              clearTimeout(authTimeout);
              this.handleRegistration(peer, msg, remoteAddr);
            } else {
              this.sendTo(ws, {
                type: 'auth.fail',
                to: tempId,
                payload: { reason: 'expected auth.response or peer.register' },
              });
              ws.close(4002, 'bad auth sequence');
            }
            return;
          }

          this.handleMessage(peer, msg);
        } catch (err) {
          console.error(`[mesh-hub] failed to parse message from ${peer.id}:`, err);
        }
      });

      ws.on('close', (code) => {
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
    for (const peer of this.connectedPeers.values()) {
      if (peer.pingTimer) clearInterval(peer.pingTimer);
      peer.ws.close(1001, 'hub shutting down');
    }
    this.connectedPeers.clear();

    for (const [, pending] of this.pendingReplies) {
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

  get meshActions(): MeshActions {
    return this;
  }

  // ── Auth (Ed25519 challenge-response) ────────────────────────────────────

  private handleAuthResponse(peer: ConnectedPeer, msg: MeshMessage, remoteAddr: string): void {
    const payload = msg.payload as unknown as AuthResponsePayload;

    if (!peer.pendingChallenge) {
      this.sendTo(peer.ws, { type: 'auth.fail', to: peer.id, payload: { reason: 'no pending challenge' } });
      peer.ws.close(4003, 'no challenge');
      return;
    }

    // Verify signature
    const valid = verifyChallenge(peer.pendingChallenge, payload.signature, payload.publicKey);
    if (!valid) {
      console.warn(`[mesh-hub] auth failed for '${payload.peerId}' — invalid signature`);
      this.sendTo(peer.ws, { type: 'auth.fail', to: peer.id, payload: { reason: 'invalid signature' } });
      peer.ws.close(4003, 'bad signature');
      return;
    }

    // Check trusted peers list
    const trusted = this.trustedPeers.get(payload.peerId);
    if (!trusted) {
      console.warn(`[mesh-hub] auth failed for '${payload.peerId}' — not in trusted peers`);
      this.sendTo(peer.ws, { type: 'auth.fail', to: peer.id, payload: { reason: 'unknown peer — use peer.register to request access' } });
      peer.ws.close(4004, 'untrusted peer');
      return;
    }

    // Verify public key matches what we have on file
    if (trusted.publicKey !== payload.publicKey) {
      console.warn(`[mesh-hub] auth failed for '${payload.peerId}' — public key mismatch (possible key rotation or impersonation)`);
      this.sendTo(peer.ws, { type: 'auth.fail', to: peer.id, payload: { reason: 'public key mismatch' } });
      peer.ws.close(4005, 'key mismatch');
      return;
    }

    // Auth success — disconnect any existing connection with same ID
    const existing = this.connectedPeers.get(payload.peerId);
    if (existing) {
      console.log(`[mesh-hub] peer '${payload.peerId}' reconnecting — closing old connection`);
      if (existing.pingTimer) clearInterval(existing.pingTimer);
      existing.ws.close(4006, 'superseded');
      this.connectedPeers.delete(payload.peerId);
    }

    peer.id = payload.peerId;
    peer.capabilities = trusted.capabilities ?? payload.capabilities ?? [];
    peer.authenticated = true;
    peer.pendingChallenge = undefined;

    this.connectedPeers.set(peer.id, peer);

    // Start keepalive
    peer.pingTimer = setInterval(() => {
      if (peer.ws.readyState === WebSocket.OPEN) {
        this.sendTo(peer.ws, { type: 'ping', to: peer.id, payload: { t: Date.now() } });
      }
    }, 30_000);

    this.sendTo(peer.ws, {
      type: 'auth.ok',
      to: peer.id,
      payload: { assignedPeerId: peer.id },
      replyTo: msg.id,
    });

    console.log(`[mesh-hub] peer '${peer.id}' authenticated (Ed25519) — capabilities: [${peer.capabilities.join(', ')}]`);

    if (this.bus) {
      this.bus.emit(new MeshMessageEvent(
        'hub', peer.id, 'peer.connected',
        { peerId: peer.id, capabilities: peer.capabilities },
        'mesh-hub',
      ));
    }
  }

  // ── Peer Registration ────────────────────────────────────────────────────

  private handleRegistration(peer: ConnectedPeer, msg: MeshMessage, remoteAddr: string): void {
    const payload = msg.payload as unknown as PeerRegisterPayload;

    if (this.config.allowRegistration === false) {
      this.sendTo(peer.ws, { type: 'peer.denied', to: peer.id, payload: { reason: 'registration disabled' } });
      peer.ws.close(4007, 'registration disabled');
      return;
    }

    // Already trusted?
    if (this.trustedPeers.has(payload.peerId)) {
      this.sendTo(peer.ws, { type: 'peer.denied', to: peer.id, payload: { reason: 'peer ID already registered — use auth.response' } });
      peer.ws.close(4008, 'already registered');
      return;
    }

    // Queue for approval
    this._pendingRegistrations.set(payload.peerId, {
      peerId: payload.peerId,
      publicKey: payload.publicKey,
      capabilities: payload.capabilities,
      description: payload.description,
      requestedAt: Date.now(),
      remoteAddress: remoteAddr,
    });

    this.sendTo(peer.ws, {
      type: 'peer.registered',
      to: peer.id,
      payload: { message: 'registration queued — awaiting operator approval' },
      replyTo: msg.id,
    });

    console.log(`[mesh-hub] peer '${payload.peerId}' requested registration from ${remoteAddr} — awaiting approval`);

    // Notify on event bus so the agent can surface it
    if (this.bus) {
      this.bus.emit(new MeshMessageEvent(
        peer.id, this.config.peerId, 'peer.register',
        { ...payload, remoteAddress: remoteAddr },
        'mesh-hub',
      ));
    }

    peer.ws.close(4009, 'registration queued');
  }

  // ── Peer Trust Management (called by tools) ─────────────────────────────

  approvePeer(peerId: string, capabilityOverrides?: string[]): boolean {
    const pending = this._pendingRegistrations.get(peerId);
    if (!pending) return false;

    const trusted: TrustedPeer = {
      publicKey: pending.publicKey,
      capabilities: capabilityOverrides ?? pending.capabilities,
      description: pending.description,
      approvedAt: new Date().toISOString(),
    };

    this.trustedPeers.set(peerId, trusted);
    this._pendingRegistrations.delete(peerId);
    this.persistTrustedPeers();

    console.log(`[mesh-hub] approved peer '${peerId}'`);
    return true;
  }

  denyPeer(peerId: string): boolean {
    const deleted = this._pendingRegistrations.delete(peerId);
    if (deleted) console.log(`[mesh-hub] denied peer '${peerId}'`);
    return deleted;
  }

  revokePeer(peerId: string): boolean {
    const deleted = this.trustedPeers.delete(peerId);
    if (deleted) {
      // Disconnect if currently connected
      const connected = this.connectedPeers.get(peerId);
      if (connected) {
        connected.ws.close(4010, 'revoked');
        this.connectedPeers.delete(peerId);
      }
      this.persistTrustedPeers();
      console.log(`[mesh-hub] revoked peer '${peerId}'`);
    }
    return deleted;
  }

  private persistTrustedPeers(): void {
    if (!this.config.trustedPeersPath) return;
    try {
      const obj: Record<string, TrustedPeer> = {};
      for (const [id, peer] of this.trustedPeers) {
        obj[id] = peer;
      }
      writeFileSync(this.config.trustedPeersPath, JSON.stringify(obj, null, 2));
    } catch (err) {
      console.error('[mesh-hub] failed to persist trusted peers:', (err as Error).message);
    }
  }

  // ── Message Routing ──────────────────────────────────────────────────────

  private handleMessage(peer: ConnectedPeer, msg: MeshMessage): void {
    if (msg.type === 'pong') {
      const sentAt = (msg.payload as { t?: number }).t;
      if (sentAt) peer.latencyMs = Date.now() - sentAt;
      return;
    }

    if (msg.type === 'ping') {
      this.sendTo(peer.ws, { type: 'pong', to: peer.id, payload: msg.payload, replyTo: msg.id });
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

    // Stamp the authenticated sender. Spokes write their own `from`; never trust
    // it, or a peer could impersonate another to get past acceptTasksFrom.
    if (msg.from !== peer.id) {
      if (msg.from) {
        console.warn(`[mesh-hub] peer '${peer.id}' sent ${msg.type} with from='${msg.from}' — overriding`);
      }
      msg.from = peer.id;
    }

    // Task ACL: anything that makes a machine do work must pass the
    // sender's sendTasksTo and the target's acceptTasksFrom.
    if (isTaskMessage(msg.type)) {
      const target = msg.to === '*' ? this.config.peerId : msg.to;
      if (!this.authorizeTask(peer.id, target, msg.type)) {
        const reason = this.taskDenyReason(peer.id, target);
        const taskId = (msg.payload as { taskId?: unknown } | undefined)?.taskId;
        this.sendTo(peer.ws, {
          type: 'task.failed',
          to: peer.id,
          payload: { taskId, error: `task rejected: ${reason}`, rejected: true, durationMs: 0 },
          replyTo: msg.id,
        });
        return;
      }
    }

    // Route to specific peer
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
        peer.id, msg.to, msg.type, msg.payload,
        'mesh-hub', undefined, msg,
      ));
    }
  }

  // ── Task ACL ─────────────────────────────────────────────────────────────

  /** Policy for a peer ID. The hub's own policy comes from its config. */
  private policyFor(peerId: string): { acceptTasksFrom?: string[]; sendTasksTo?: string[] } | undefined {
    if (peerId === this.config.peerId) {
      return { acceptTasksFrom: this.config.acceptTasksFrom };
    }
    return this.trustedPeers.get(peerId);
  }

  private taskDenyReason(from: string, to: string): string {
    const d = checkTaskRoute(from, to, this.policyFor(from), this.policyFor(to));
    return d.allowed ? '' : d.reason;
  }

  /**
   * Check whether `from` may send work to `to`. Logs rejections.
   * Public so tools/tests can query policy without sending.
   */
  authorizeTask(from: string, to: string, msgType = 'task.request'): boolean {
    const d = checkTaskRoute(from, to, this.policyFor(from), this.policyFor(to));
    if (!d.allowed) {
      console.warn(`[mesh-hub] REJECTED ${msgType} ${from} → ${to}: ${d.reason}`);
    }
    return d.allowed;
  }

  /** Throws if the hub may not send this message (task ACL). */
  private assertHubMaySend(msg: Omit<MeshMessage, 'id' | 'timestamp' | 'from'>): void {
    if (!isTaskMessage(msg.type)) return;
    if (msg.to === '*') {
      throw new Error(`refusing to broadcast ${msg.type} — tasks must target a specific peer`);
    }
    if (!this.authorizeTask(this.config.peerId, msg.to, msg.type)) {
      throw new Error(`task rejected: ${this.taskDenyReason(this.config.peerId, msg.to)}`);
    }
  }

  // ── MeshActions Implementation ───────────────────────────────────────────

  async send(msg: Omit<MeshMessage, 'id' | 'timestamp' | 'from'>): Promise<void> {
    this.assertHubMaySend(msg);
    const fullMsg: MeshMessage = {
      id: randomUUID(),
      from: this.config.peerId,
      timestamp: Date.now(),
      ...msg,
    };

    if (msg.to === '*') {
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
    this.assertHubMaySend(msg);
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
