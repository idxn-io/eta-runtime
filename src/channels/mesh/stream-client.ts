/**
 * src/channels/mesh/stream-client.ts
 *
 * WebSocket client for connecting to mesh stream servers.
 *
 * The hub/requester uses this to connect to a spoke's ephemeral stream server
 * after receiving a `task.accept` with stream endpoint information.
 */

import WebSocket from 'ws';
import { EventEmitter } from 'node:events';
import type { StreamFrame, StreamControlFrame, StreamTextFrame } from './stream-server.js';

// ─── Stream Connection Configuration ──────────────────────────────────────────

export interface StreamClientConfig {
  /** Connection timeout in ms (default: 10000) */
  connectionTimeoutMs?: number;
  /** Maximum frame size in bytes (default: 16MB) */
  maxFrameSize?: number;
}

// ─── Stream Connection Interface ───────────────────────────────────────────────

export interface StreamConnection extends EventEmitter {
  /** Whether the connection is open */
  readonly connected: boolean;
  /** Stream endpoint URL */
  readonly endpoint: string;
  /** Send binary data to the server */
  sendBinary(data: Buffer): boolean;
  /** Send a control message to the server */
  sendControl(data: 'start' | 'stop' | 'end'): boolean;
  /** Send text data to the server */
  sendText(data: string, seq?: number): boolean;
  /** Close the connection */
  close(): void;
}

// ─── Stream Connection Implementation ──────────────────────────────────────────

export class StreamConnectionImpl extends EventEmitter implements StreamConnection {
  readonly endpoint: string;
  
  private ws: WebSocket;
  private config: Required<StreamClientConfig>;
  private _connected = false;

  constructor(endpoint: string, config: StreamClientConfig) {
    super();
    this.endpoint = endpoint;
    this.config = {
      connectionTimeoutMs: config.connectionTimeoutMs ?? 10_000,
      maxFrameSize: config.maxFrameSize ?? 16 * 1024 * 1024,
    };

    // Create WebSocket connection
    this.ws = new WebSocket(endpoint, {
      maxPayload: this.config.maxFrameSize,
    });

    this.setupWebSocket();
  }

  get connected(): boolean {
    return this._connected && this.ws.readyState === WebSocket.OPEN;
  }

  private setupWebSocket(): void {
    // Set up connection timeout
    const timeout = setTimeout(() => {
      if (!this._connected) {
        console.error(`[stream-client] connection timeout to ${this.endpoint}`);
        this.ws.terminate();
        this.emit('error', new Error('connection timeout'));
      }
    }, this.config.connectionTimeoutMs);

    this.ws.on('open', () => {
      clearTimeout(timeout);
      this._connected = true;
      console.log(`[stream-client] connected to ${this.endpoint}`);
      this.emit('connection');
    });

    this.ws.on('message', (data, isBinary) => {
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
          console.error(`[stream-client] failed to parse JSON frame:`, err);
          this.emit('error', err);
        }
      }
    });

    this.ws.on('close', (code, reason) => {
      clearTimeout(timeout);
      this._connected = false;
      console.log(`[stream-client] disconnected from ${this.endpoint} (${code}: ${reason})`);
      this.emit('close', code, reason.toString());
    });

    this.ws.on('error', (err) => {
      clearTimeout(timeout);
      console.error(`[stream-client] WebSocket error:`, err);
      this.emit('error', err);
    });
  }

  sendBinary(data: Buffer): boolean {
    if (!this.connected) return false;
    this.ws.send(data);
    return true;
  }

  sendControl(data: 'start' | 'stop' | 'end'): boolean {
    if (!this.connected) return false;
    const frame: StreamControlFrame = { type: 'control', data };
    this.ws.send(JSON.stringify(frame));
    return true;
  }

  sendText(data: string, seq?: number): boolean {
    if (!this.connected) return false;
    const frame: StreamTextFrame = { type: 'text', data, seq };
    this.ws.send(JSON.stringify(frame));
    return true;
  }

  close(): void {
    if (this.ws.readyState === WebSocket.OPEN) {
      this.ws.close(1000, 'client closing');
    } else {
      this.ws.terminate();
    }
  }
}

// ─── Factory Function ──────────────────────────────────────────────────────────

/**
 * Connect to a stream endpoint and return a StreamConnection.
 * 
 * @param endpoint WebSocket URL to connect to
 * @param config Client configuration
 * @returns Promise that resolves when connection is established
 */
export async function connectToStream(
  endpoint: string, 
  config: StreamClientConfig = {}
): Promise<StreamConnection> {
  const connection = new StreamConnectionImpl(endpoint, config);
  
  // Wait for connection to be established
  await new Promise<void>((resolve, reject) => {
    const cleanup = () => {
      connection.off('connection', onConnection);
      connection.off('error', onError);
    };
    
    const onConnection = () => {
      cleanup();
      resolve();
    };
    
    const onError = (err: Error) => {
      cleanup();
      reject(err);
    };
    
    connection.on('connection', onConnection);
    connection.on('error', onError);
  });

  return connection;
}