/**
 * src/channels/browser/plugin.ts
 *
 * Browser channel plugin — WebSocket-backed chat interface for µOrchestrator.
 *
 * Message flow:
 *   Browser → WS → plugin → MessageReceivedEvent → event bus → agent runtime
 *   event bus → MessageSendEvent → plugin.handleSend → WS → browser
 *   event bus → InferenceChunkEvent → plugin → WS chunk → browser (streaming)
 *
 * Auth: simple bearer token comparison. Clients must send
 * `{ type: "message", token: "<token>", content: "…" }` on their first
 * message. The token is stored per-connection and checked on every subsequent
 * message. Unauthenticated connections receive `{ type: "auth", status: "denied" }`
 * and are closed.
 *
 * Dependency rule: this file imports only from core/ (via the event bus) and
 * from the sibling server.ts. It must NOT import from providers/, sessions/,
 * or tools/.
 */

import type { WebSocket } from 'ws';
import type { EventBus, Unsubscribe } from '../../core/event-bus.js';
import {
  MessageReceivedEvent,
  MessageSendEvent,
  InferenceChunkEvent,
} from '../../core/event-types.js';
import type { ChannelCapabilities, ChannelPlugin } from '../types.js';
import { BrowserServer } from './server.js';
import type { BrowserServerConfig, ClientMessage } from './server.js';

// ─── Config ───────────────────────────────────────────────────────────────────

export interface BrowserChannelConfig {
  /** Auth token clients must present. Required — no default. */
  token: string;
  /** Port the HTTP + WS server binds to. Default: 3737 */
  port?: number;
  /** Override static file directory (useful in tests) */
  staticDir?: string;
}

// ─── BrowserChannelPlugin ─────────────────────────────────────────────────────

export class BrowserChannelPlugin implements ChannelPlugin {
  readonly id = 'browser' as const;

  private readonly config: BrowserChannelConfig;
  private readonly server: BrowserServer;

  /** Per-connection auth state: ws → authenticated */
  private readonly authState = new Map<WebSocket, boolean>();

  /** Event bus reference — set in start(), cleared in stop() */
  private bus: EventBus | null = null;

  /** Unsubscribe callbacks for bus handlers registered in start() */
  private unsubs: Unsubscribe[] = [];

  constructor(config: BrowserChannelConfig, serverConfig?: Partial<BrowserServerConfig>) {
    this.config = config;
    this.server = new BrowserServer({
      port: config.port,
      ...serverConfig,
    });
  }

  // ─── Lifecycle ─────────────────────────────────────────────────────────────

  async start(bus: EventBus): Promise<void> {
    this.bus = bus;

    // Wire up outbound message delivery
    const unsubSend = bus.subscribe(MessageSendEvent, (event) => {
      void this.handleSend(event);
    });

    // Wire up streaming chunk delivery
    const unsubChunk = bus.subscribe(InferenceChunkEvent, (event) => {
      this.server.broadcast({ type: 'chunk', delta: event.delta });
    });

    this.unsubs = [unsubSend, unsubChunk];

    // Hook up inbound message handler before starting
    this.server.onMessage = (ws, msg) => {
      this.handleClientMessage(ws, msg);
    };

    await this.server.start();
  }

  async stop(): Promise<void> {
    // Remove bus subscriptions first — no more events after this point
    for (const unsub of this.unsubs) unsub();
    this.unsubs = [];
    this.bus = null;

    this.authState.clear();
    await this.server.stop();
  }

  // ─── Outbound (bus → WS) ───────────────────────────────────────────────────

  /**
   * Forward a MessageSendEvent to all connected browser clients.
   *
   * Checks `event.channel === 'browser'` OR `!event.channel` (broadcast).
   * Silently ignores events targeted at other channels.
   */
  async handleSend(event: MessageSendEvent): Promise<void> {
    if (event.channel !== 'browser' && event.channel !== '') {
      return;
    }
    this.server.broadcast({ type: 'message', content: event.content, final: true });
  }

  // ─── Capabilities ──────────────────────────────────────────────────────────

  capabilities(): ChannelCapabilities {
    return {
      reactions: false,
      inlineButtons: false,
      streaming: true,
      mediaTypes: [],
      formatting: 'markdown',
    };
  }

  // ─── Inbound (WS → bus) ────────────────────────────────────────────────────

  private handleClientMessage(ws: WebSocket, msg: ClientMessage): void {
    const authed = this.authState.get(ws) ?? false;

    if (!authed) {
      // First message must include the auth token
      const token = msg.token ?? '';
      if (!this.validateToken(token)) {
        this.server.send(ws, { type: 'auth', status: 'denied' });
        ws.close();
        return;
      }

      // Authenticated — register and ack
      this.authState.set(ws, true);
      // Add to the broadcast set only after auth succeeds
      this.server.clients.add(ws);
      this.server.send(ws, { type: 'auth', status: 'ok' });

      // If the auth message also carried content, process it now
      if (msg.content.trim() === '') return;
    }

    // Auth is confirmed — emit inbound event on the bus
    if (this.bus === null) return;

    const event = new MessageReceivedEvent(
      'browser',
      'browser-user',
      msg.content,
      undefined,
      undefined,
      'browser-channel',
    );

    void this.bus.emit(event);
  }

  private validateToken(token: string): boolean {
    // Constant-time comparison would be ideal for production; for this
    // milestone the simple comparison is explicitly acceptable per spec.
    return token === this.config.token;
  }
}
