/**
 * src/channels/mesh/stream-server.ts
 *
 * Ephemeral WebSocket server for mesh streaming tasks.
 *
 * When a spoke receives a streaming task request, it:
 * 1. Creates a stream server on a random available port
 * 2. Sends `task.accept` with the stream endpoint URL
 * 3. Waits for the requester to connect to the stream endpoint
 * 4. Handles bidirectional frames (audio/text/control)
 * 5. Auto-closes after timeout if no connection arrives
 */

import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { EventEmitter } from 'node:events';
import { WebSocketServer, WebSocket } from 'ws';

// ─── Stream Server Configuration ─────────────────────────────────────────────

export interface StreamServerConfig {
  /** Connection timeout in ms (default: 30000) */
  connectionTimeoutMs?: number;
  /** Maximum frame size in bytes (default: 16MB) */
  maxFrameSize?: number;
  /** Bind address (default: '0.0.0.0') */
  bindAddress?: string;
}

// ─── Stream Server Interface ──────────────────────────────────────────────────

export interface StreamServer extends EventEmitter {
  /** Port the server is listening on */
  readonly port: number;
  /** Unique stream identifier */
  readonly streamId: string;
  /** HTTP server instance */
  readonly server: ReturnType<typeof createServer>;
  /** Whether a client is currently connected */
  readonly connected: boolean;
  /** Send binary data to the connected client */
  sendBinary(data: Buffer): boolean;
  /** Send a control message to the connected client */
  sendControl(data: 'start' | 'stop' | 'end'): boolean;
  /** Send text data to the connected client */
  sendText(data: string, seq?: number): boolean;
  /** Close the server and cleanup resources */
  close(): Promise<void>;
}

// ─── Frame Types ────────────────────────────────────────────────────────────────

export interface StreamControlFrame {
  type: 'control';
  data: 'start' | 'stop' | 'end';
}

export interface StreamTextFrame {
  type: 'text';
  data: string;
  seq?: number;
}

export type StreamFrame = StreamControlFrame | StreamTextFrame;

// ─── Stream Server Implementation ──────────────────────────────────────────────

export class StreamServerImpl extends EventEmitter implements StreamServer {
  readonly port: number;
  readonly streamId: string;
  readonly server: ReturnType<typeof createServer>;
  
  private wss: WebSocketServer;
  private ws: WebSocket | null = null;
  private connectionTimer: ReturnType<typeof setTimeout> | null = null;
  private config: Required<StreamServerConfig>;
  private closed = false;

  constructor(port: number, streamId: string, config: StreamServerConfig) {
    super();
    this.port = port;
    this.streamId = streamId;
    this.config = {
      connectionTimeoutMs: config.connectionTimeoutMs ?? 30_000,
      maxFrameSize: config.maxFrameSize ?? 16 * 1024 * 1024,
      bindAddress: config.bindAddress ?? '0.0.0.0',
    };

    // Create HTTP server
    this.server = createServer();
    
    // Create WebSocket server
    this.wss = new WebSocketServer({ 
      server: this.server,
      path: `/stream/${streamId}`,
      maxPayload: this.config.maxFrameSize,
    });

    this.setupWebSocketServer();
    this.setupConnectionTimeout();
  }

  get connected(): boolean {
    return this.ws !== null && this.ws.readyState === WebSocket.OPEN;
  }

  private setupWebSocketServer(): void {
    this.wss.on('connection', (ws, req) => {
      if (this.ws !== null) {
        // Reject additional connections
        ws.close(1008, 'server already has an active connection');
        return;
      }

      console.log(`[stream-server] client connected to stream ${this.streamId} from ${req.socket.remoteAddress}`);
      this.ws = ws;
      this.clearConnectionTimeout();

      // Set up message handlers
      ws.on('message', (data, isBinary) => {
        if (isBinary) {
          // Binary frame (audio data)
          this.emit('frame', data);
        } else {
          // Text frame (JSON control/text messages)
          try {
            const frame = JSON.parse(data.toString()) as StreamFrame;
            if (frame.type === 'control') {
              this.emit('control', frame.data);
            } else if (frame.type === 'text') {
              this.emit('text', frame.data, frame.seq);
            }
            this.emit('frame', frame);
          } catch (err) {
            console.error(`[stream-server] failed to parse JSON frame:`, err);
            ws.close(1003, 'invalid frame format');
          }
        }
      });

      ws.on('close', (code, reason) => {
        console.log(`[stream-server] client disconnected from stream ${this.streamId} (${code}: ${reason})`);
        this.ws = null;
        this.emit('close', code, reason.toString());
      });

      ws.on('error', (err) => {
        console.error(`[stream-server] WebSocket error on stream ${this.streamId}:`, err);
        this.emit('error', err);
      });

      // Emit connection event
      this.emit('connection', ws);
    });

    this.wss.on('error', (err) => {
      console.error(`[stream-server] WebSocket server error:`, err);
      this.emit('error', err);
    });
  }

  private setupConnectionTimeout(): void {
    this.connectionTimer = setTimeout(() => {
      if (!this.connected && !this.closed) {
        console.log(`[stream-server] no connection within ${this.config.connectionTimeoutMs}ms, closing stream ${this.streamId}`);
        this.close();
      }
    }, this.config.connectionTimeoutMs);
  }

  private clearConnectionTimeout(): void {
    if (this.connectionTimer) {
      clearTimeout(this.connectionTimer);
      this.connectionTimer = null;
    }
  }

  /**
   * Send binary data to the connected client
   */
  sendBinary(data: Buffer): boolean {
    if (!this.connected) return false;
    this.ws!.send(data);
    return true;
  }

  /**
   * Send a control message to the connected client
   */
  sendControl(data: 'start' | 'stop' | 'end'): boolean {
    if (!this.connected) return false;
    const frame: StreamControlFrame = { type: 'control', data };
    this.ws!.send(JSON.stringify(frame));
    return true;
  }

  /**
   * Send text data to the connected client
   */
  sendText(data: string, seq?: number): boolean {
    if (!this.connected) return false;
    const frame: StreamTextFrame = { type: 'text', data, seq };
    this.ws!.send(JSON.stringify(frame));
    return true;
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;

    this.clearConnectionTimeout();

    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.close(1000, 'server closing');
    }

    // Close WebSocket server
    await new Promise<void>((resolve, reject) => {
      this.wss.close((err) => {
        if (err) reject(err);
        else resolve();
      });
    });

    // Close HTTP server
    await new Promise<void>((resolve, reject) => {
      this.server.close((err) => {
        if (err) reject(err);
        else resolve();
      });
    });

    console.log(`[stream-server] closed stream ${this.streamId} on port ${this.port}`);
  }
}

// ─── Factory Function ──────────────────────────────────────────────────────────

/**
 * Create and start a new stream server on a random available port.
 * 
 * @param config Stream server configuration
 * @returns Promise that resolves with the started stream server
 */
export async function createStreamServer(config: StreamServerConfig = {}): Promise<StreamServer> {
  const streamId = randomUUID();
  const server = createServer();
  
  // Listen on random port (port 0)
  const port = await new Promise<number>((resolve, reject) => {
    server.listen(0, config.bindAddress ?? '0.0.0.0', () => {
      const addr = server.address();
      if (!addr || typeof addr === 'string') {
        reject(new Error('failed to get server port'));
        return;
      }
      resolve(addr.port);
    });
    server.on('error', reject);
  });

  // Close the temporary server and create the actual stream server
  server.close();
  
  const streamServer = new StreamServerImpl(port, streamId, config);
  
  // Start the stream server
  await new Promise<void>((resolve, reject) => {
    streamServer.server.listen(port, config.bindAddress ?? '0.0.0.0', () => {
      console.log(`[stream-server] started stream ${streamId} on port ${port}`);
      resolve();
    });
    streamServer.server.on('error', reject);
  });

  return streamServer;
}