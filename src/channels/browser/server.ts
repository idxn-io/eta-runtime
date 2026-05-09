/**
 * src/channels/browser/server.ts
 *
 * HTTP + WebSocket server for the browser channel plugin.
 *
 * Responsibilities:
 *   - Serve static files from the `static/` directory (primarily index.html)
 *   - Upgrade `/ws` requests to WebSocket connections
 *   - Provide a `/health` endpoint for liveness checks
 *   - Track active client connections (WebSocket instances)
 *
 * This module is deliberately transport-only: it knows nothing about the event
 * bus, session keys, or inference. The plugin layer (plugin.ts) attaches message
 * handlers after calling server.start().
 */

import * as http from 'node:http';
import * as fs from 'node:fs';
import * as path from 'node:path';

import { WebSocketServer, WebSocket } from 'ws';

// ─── Config ───────────────────────────────────────────────────────────────────

export interface BrowserServerConfig {
  /** TCP port to listen on. Default: 3737 */
  port: number;
  /** Absolute path to the directory containing static assets */
  staticDir: string;
}

// ─── Wire protocol types ──────────────────────────────────────────────────────

// Client → Server
export interface ClientMessage {
  type: 'message';
  content: string;
  token?: string;
  username?: string;
  password?: string;
}

// Server → Client (discriminated union)
export type ServerMessage =
  | { type: 'message'; content: string; final: boolean }
  | { type: 'chunk'; delta: string }
  | { type: 'error'; error: string }
  | { type: 'auth'; status: 'ok' | 'denied' }
  | { type: 'history'; role: 'user' | 'assistant'; content: string; timestamp: number }
  | { type: 'tool-start'; toolName: string; params: Record<string, unknown>; sessionKey?: string; content?: string }
  | { type: 'tool-end'; toolName: string; result: string; error?: string; sessionKey?: string };

// ─── BrowserServer ────────────────────────────────────────────────────────────

export class BrowserServer {
  private readonly config: BrowserServerConfig;
  private httpServer: http.Server | null = null;
  private wss: WebSocketServer | null = null;

  /** Active authenticated WebSocket clients */
  readonly clients: Set<WebSocket> = new Set();

  /**
   * Called by the plugin after start() with the validated handler.
   * Receives parsed ClientMessage payloads only (auth already stripped).
   */
  onMessage: ((ws: WebSocket, msg: ClientMessage) => void) | null = null;

  constructor(config: Partial<BrowserServerConfig> = {}) {
    this.config = {
      port: config.port ?? 3737,
      staticDir: config.staticDir ?? defaultStaticDir(),
    };
  }

  // ─── Lifecycle ─────────────────────────────────────────────────────────────

  start(): Promise<void> {
    return new Promise((resolve, reject) => {
      this.httpServer = http.createServer((req, res) => {
        this.handleHttp(req, res);
      });

      this.wss = new WebSocketServer({ noServer: true });

      // Upgrade HTTP → WS only on /ws path
      this.httpServer.on('upgrade', (req, socket, head) => {
        const pathname = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`).pathname;
        if (pathname !== '/ws') {
          socket.destroy();
          return;
        }
        this.wss!.handleUpgrade(req, socket, head, (ws) => {
          this.wss!.emit('connection', ws, req);
        });
      });

      this.wss.on('connection', (ws) => {
        this.handleConnection(ws);
      });

      this.httpServer.once('error', reject);

      // SO_REUSEADDR: allow binding even if the previous process's socket is in
      // TIME_WAIT. Without this, rapid restarts (systemd, watchdog) fail with
      // EADDRINUSE because the kernel holds the port for ~60s after close.
      this.httpServer.listen({ port: this.config.port, exclusive: false }, () => {
        resolve();
      });
    });
  }

  stop(): Promise<void> {
    return new Promise((resolve) => {
      // Close all client connections first
      for (const client of this.clients) {
        client.terminate();
      }
      this.clients.clear();

      const closers: Promise<void>[] = [];

      if (this.wss) {
        closers.push(
          new Promise<void>((res) => {
            this.wss!.close(() => res());
          }),
        );
        this.wss = null;
      }

      if (this.httpServer) {
        closers.push(
          new Promise<void>((res) => {
            this.httpServer!.close(() => res());
          }),
        );
        this.httpServer = null;
      }

      Promise.all(closers).then(() => resolve()).catch(() => resolve());
    });
  }

  // ─── HTTP handler ──────────────────────────────────────────────────────────

  private handleHttp(req: http.IncomingMessage, res: http.ServerResponse): void {
    const pathname = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`).pathname;

    if (pathname === '/health') {
      const body = JSON.stringify({ status: 'ok', connections: this.clients.size });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(body);
      return;
    }

    // Serve index.html for root and anything else (SPA-style)
    const filePath = path.join(this.config.staticDir, 'index.html');
    fs.readFile(filePath, (err, data) => {
      if (err) {
        res.writeHead(404, { 'Content-Type': 'text/plain' });
        res.end('Not found');
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(data);
    });
  }

  // ─── WebSocket handler ─────────────────────────────────────────────────────

  private handleConnection(ws: WebSocket): void {
    ws.on('message', (raw) => {
      let parsed: unknown;

      try {
        parsed = JSON.parse(raw.toString());
      } catch {
        this.send(ws, { type: 'error', error: 'invalid JSON' });
        return;
      }

      if (!isClientMessage(parsed)) {
        this.send(ws, { type: 'error', error: 'invalid message format' });
        return;
      }

      this.onMessage?.(ws, parsed);
    });

    ws.on('close', () => {
      this.clients.delete(ws);
    });

    ws.on('error', () => {
      this.clients.delete(ws);
    });
  }

  // ─── Sending ───────────────────────────────────────────────────────────────

  /** Send a typed message to a single WebSocket client */
  send(ws: WebSocket, msg: ServerMessage): void {
    if (ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(msg));
    }
  }

  /** Broadcast a typed message to all authenticated clients */
  broadcast(msg: ServerMessage): void {
    for (const client of this.clients) {
      this.send(client, msg);
    }
  }
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

/** Resolve the static dir relative to this compiled file's location */
function defaultStaticDir(): string {
  // __filename equivalent in ESM: resolve from the compiled output path.
  // During tests this value is overridden via config, so the exact path only
  // matters for production use where dist/channels/browser/server.js lives.
  const dirname = path.dirname(new URL(import.meta.url).pathname);
  return path.join(dirname, 'static');
}

function isClientMessage(val: unknown): val is ClientMessage {
  return (
    typeof val === 'object' &&
    val !== null &&
    (val as Record<string, unknown>)['type'] === 'message' &&
    typeof (val as Record<string, unknown>)['content'] === 'string'
  );
}
