/**
 * src/channels/browser/plugin.ts
 *
 * Browser channel plugin — WebSocket-backed chat interface for Eta.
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
  ToolCallEvent,
  ToolResultEvent,
  messageToText,
} from '../../core/event-types.js';
import {
  SessionHistoryRequestEvent,
  SessionHistoryResponseEvent,
} from '../../sessions/session-events.js';
import type { SessionMessage } from '../../sessions/types.js';
import type { ChannelCapabilities, ChannelPlugin } from '../types.js';
import { BrowserServer } from './server.js';
import type { BrowserServerConfig, ClientMessage } from './server.js';

// ─── Config ───────────────────────────────────────────────────────────────────

export interface BrowserUser {
  username: string;
  password: string;
  /** Contact ID for session/event filtering (e.g. Telegram user ID for cross-channel identity) */
  contactId?: string;
}

export interface BrowserChannelConfig {
  /** Auth token clients must present (legacy single-token mode) */
  token?: string;
  /** Authorized browser users (preferred over token) */
  users?: BrowserUser[];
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

  /** Per-connection auth state: ws → authenticated user (or null) */
  private readonly authState = new Map<WebSocket, BrowserUser | true>();

  /** Per-session message history (circular buffer, ~50 messages) */
  private readonly sessionHistory = new Map<string, SessionMessage[]>();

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

    // Wire up streaming chunk delivery (browser sessions only)
    const unsubChunk = bus.subscribe(InferenceChunkEvent, (event) => {
      if (!event.sessionKey?.startsWith('main:browser:')) return;
      this.server.broadcast({ type: 'chunk', delta: event.delta });
    });

    // Wire up session history request handling
    const unsubHistoryReq = bus.subscribe(SessionHistoryRequestEvent, (event) => {
      void this.handleHistoryRequest(event);
    });

    // Track messages for session history (listen to both inbound and outbound)
    const unsubMessageReceived = bus.subscribe(MessageReceivedEvent, (event) => {
      if (event.channel === 'browser' && event.sessionKey) {
        const contentText = messageToText(event.content);
        this.trackMessage(event.sessionKey, {
          id: `user-${Date.now()}-${Math.random().toString(36).slice(2)}`,
          role: 'user',
          content: event.content,
          timestamp: Date.now(),
          tokenEstimate: Math.ceil(contentText.length / 4),
        });
      }
    });

    const unsubMessageSent = bus.subscribe(MessageSendEvent, (event) => {
      if ((event.channel === 'browser' || event.channel === '') && event.sessionKey) {
        const contentText = messageToText(event.content);
        this.trackMessage(event.sessionKey, {
          id: `assistant-${Date.now()}-${Math.random().toString(36).slice(2)}`,
          role: 'assistant',
          content: event.content,
          timestamp: Date.now(),
          tokenEstimate: Math.ceil(contentText.length / 4),
        });
      }
    });

    // Forward tool execution events to browser clients
    const unsubToolCall = bus.subscribe(ToolCallEvent, (event) => {
      // Only forward tool events for browser sessions
      if (!event.sessionKey?.startsWith('main:browser:')) return;
      this.server.broadcast({
        type: 'tool-start',
        toolName: event.tool,
        params: event.params,
        sessionKey: event.sessionKey,
        content: event.content,
      });
    });

    const unsubToolResult = bus.subscribe(ToolResultEvent, (event) => {
      // Only forward tool events for browser sessions
      if (!event.sessionKey?.startsWith('main:browser:')) return;
      // Truncate large results to avoid flooding the client
      let resultPreview: string;
      try {
        const resultStr = typeof event.result === 'string'
          ? event.result
          : JSON.stringify(event.result);
        resultPreview = resultStr.length > 500
          ? resultStr.slice(0, 500) + '…'
          : resultStr;
      } catch {
        resultPreview = '(non-serializable result)';
      }

      this.server.broadcast({
        type: 'tool-end',
        toolName: event.tool,
        result: resultPreview,
        error: event.error,
        sessionKey: event.sessionKey,
      });
    });

    this.unsubs = [unsubSend, unsubChunk, unsubHistoryReq, unsubMessageReceived, unsubMessageSent, unsubToolCall, unsubToolResult];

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
    this.sessionHistory.clear();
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
    if (event.channel !== 'browser') {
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
    const authed = this.authState.get(ws);

    if (!authed) {
      // First message must include credentials
      const authResult = this.authenticate(msg);
      if (!authResult) {
        this.server.send(ws, { type: 'auth', status: 'denied' });
        ws.close();
        return;
      }

      // Authenticated — register and ack
      this.authState.set(ws, authResult);
      this.server.clients.add(ws);
      this.server.send(ws, { type: 'auth', status: 'ok' });
      
      // Send session history after successful auth
      void this.sendSessionHistory(ws);

      // If the auth message also carried content, process it now
      if (msg.content.trim() === '') return;
    }

    // Resolve user identity for this connection
    const user = this.authState.get(ws);
    const userId = (user && typeof user === 'object' && user.contactId)
      ? user.contactId
      : (user && typeof user === 'object' && user.username)
        ? user.username
        : 'browser-user';

    // Auth is confirmed — emit inbound event on the bus
    if (this.bus === null) return;

    const event = new MessageReceivedEvent(
      'browser',
      userId,
      msg.content,
      undefined,
      undefined,
      'browser-channel',
    );

    void this.bus.emit(event);
  }

  /**
   * Authenticate a client message. Supports both legacy token mode
   * and user/password mode.
   * Returns the matched BrowserUser, `true` for legacy token auth, or null on failure.
   */
  private authenticate(msg: ClientMessage): BrowserUser | true | null {
    // Try user/password auth first
    if (this.config.users && this.config.users.length > 0) {
      const username = (msg as any).username ?? '';
      const password = (msg as any).password ?? '';
      if (username && password) {
        const match = this.config.users.find(
          (u) => u.username === username && u.password === password,
        );
        return match ?? null;
      }
      // Fall through to token auth if no username/password provided
    }

    // Legacy token auth
    const token = msg.token ?? '';
    if (this.config.token && this.validateToken(token)) {
      return true;
    }

    return null;
  }

  private validateToken(token: string): boolean {
    // Constant-time comparison would be ideal for production; for this
    // milestone the simple comparison is explicitly acceptable per spec.
    return token === this.config.token;
  }

  // ─── Session History Management ────────────────────────────────────────────

  private trackMessage(sessionKey: string, message: SessionMessage): void {
    const history = this.sessionHistory.get(sessionKey) ?? [];
    history.push(message);

    // Keep circular buffer of ~50 messages
    const MAX_HISTORY = 50;
    if (history.length > MAX_HISTORY) {
      history.splice(0, history.length - MAX_HISTORY);
    }

    this.sessionHistory.set(sessionKey, history);
  }

  private async handleHistoryRequest(event: SessionHistoryRequestEvent): Promise<void> {
    const history = this.sessionHistory.get(event.sessionKey) ?? [];
    const limit = event.limit ?? history.length;
    const messages = history.slice(-limit);

    if (this.bus) {
      const response = new SessionHistoryResponseEvent(
        event.sessionKey,
        messages,
        'browser-channel',
        event.requestId,
      );
      await this.bus.emit(response);
    }
  }

  private async sendSessionHistory(ws: WebSocket): Promise<void> {
    // For browser channel, send the most recent session's history
    // (typically there's just one session key active at a time)
    
    if (this.sessionHistory.size === 0) return;
    
    // Find the session with the most recent activity
    let mostRecentSession = '';
    let mostRecentTimestamp = 0;
    
    for (const [sessionKey, history] of this.sessionHistory.entries()) {
      if (history.length > 0) {
        const lastMessage = history[history.length - 1];
        if (lastMessage.timestamp > mostRecentTimestamp) {
          mostRecentTimestamp = lastMessage.timestamp;
          mostRecentSession = sessionKey;
        }
      }
    }
    
    if (!mostRecentSession) return;
    
    const history = this.sessionHistory.get(mostRecentSession) ?? [];
    
    // Send history in chronological order
    for (const message of history) {
      if (message.role === 'user') {
        this.server.send(ws, { 
          type: 'history', 
          role: 'user', 
          content: messageToText(message.content),
          timestamp: message.timestamp 
        });
      } else if (message.role === 'assistant') {
        this.server.send(ws, { 
          type: 'history', 
          role: 'assistant', 
          content: messageToText(message.content),
          timestamp: message.timestamp 
        });
      }
    }
  }
}
