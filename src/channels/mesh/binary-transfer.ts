/**
 * src/channels/mesh/binary-transfer.ts
 *
 * Binary file transfer over mesh WebSocket.
 *
 * When a service handler produces binary output (audio, zip, etc.),
 * instead of base64-encoding it into the JSON task result (which would
 * blow up the context window), we:
 *
 * 1. Spoke: Open an ephemeral WS server, read the file, stream it as binary frames
 * 2. Hub: Connect to the stream, collect frames, write to temp file
 *
 * This keeps binary data out of the mesh JSON message envelope entirely.
 */

import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createStreamServer, type StreamServer } from './stream-server.js';
import { connectToStream } from './stream-client.js';

const BINARY_DIR = join(tmpdir(), 'eta-mesh-binary');

// ─── Types ──────────────────────────────────────────────────────────────────────

/**
 * Marker in task results indicating binary data needs transfer.
 * Replaces `{ _binary: true, data: base64 }` from service handlers.
 */
export interface BinaryTransferOffer {
  _binaryTransfer: true;
  /** WebSocket endpoint to connect to for the file */
  endpoint: string;
  /** Stream ID for the endpoint path */
  streamId: string;
  /** MIME type of the binary data */
  contentType: string;
  /** Size in bytes */
  sizeBytes: number;
}

/**
 * Result after binary transfer completes on the receiving side.
 */
export interface BinaryTransferResult {
  _file: string;
  contentType: string;
  sizeBytes: number;
}

// ─── Spoke Side: Serve Binary ──────────────────────────────────────────────────

/**
 * Walk a task result tree and replace `{ _binary: true, data: base64 }` nodes
 * with ephemeral stream servers that will serve the binary data on connection.
 *
 * Returns the modified result tree and a list of stream servers to clean up.
 *
 * @param obj The task result object
 * @param spokeAddress The spoke's IP address (for the WS endpoint URL)
 */
export async function serveBinaryPayloads(
  obj: unknown,
  spokeAddress: string,
): Promise<{ result: unknown; servers: StreamServer[] }> {
  const servers: StreamServer[] = [];

  async function walk(node: unknown): Promise<unknown> {
    if (node === null || node === undefined || typeof node !== 'object') return node;
    if (Array.isArray(node)) {
      const items = [];
      for (const item of node) {
        items.push(await walk(item));
      }
      return items;
    }

    const record = node as Record<string, unknown>;

    // Is this a binary node from the service handler?
    if (record._binary === true && typeof record.data === 'string') {
      const contentType = (record.contentType as string) ?? 'application/octet-stream';
      const sizeBytes = (record.sizeBytes as number) ?? 0;
      const base64Data = record.data as string;

      // Create an ephemeral stream server
      const server = await createStreamServer({
        connectionTimeoutMs: 30_000,
        bindAddress: '0.0.0.0',
      });
      servers.push(server);

      // When a client connects, send the binary data and close.
      // Small delay after connection to ensure client's message handlers are ready.
      server.on('connection', () => {
        setTimeout(() => {
          const buf = Buffer.from(base64Data, 'base64');
          server.sendBinary(buf);
          server.sendControl('end');
          // Close after data is flushed
          setTimeout(() => server.close().catch(() => {}), 1000);
        }, 50);
      });

      const offer: BinaryTransferOffer = {
        _binaryTransfer: true,
        endpoint: `ws://${spokeAddress}:${server.port}/stream/${server.streamId}`,
        streamId: server.streamId,
        contentType,
        sizeBytes,
      };

      return offer;
    }

    // Recurse into nested objects
    const result: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(record)) {
      result[key] = await walk(value);
    }
    return result;
  }

  const result = await walk(obj);
  return { result, servers };
}

// ─── Hub Side: Receive Binary ──────────────────────────────────────────────────

/**
 * Walk a task result tree and replace `{ _binaryTransfer: true }` nodes
 * by connecting to the offered stream, downloading the binary, writing
 * to a temp file, and returning `{ _file, contentType, sizeBytes }`.
 *
 * @param obj The task result from the mesh reply
 * @param prefix Filename prefix for temp files
 */
export async function receiveBinaryPayloads(
  obj: unknown,
  prefix: string,
): Promise<unknown> {
  async function walk(node: unknown): Promise<unknown> {
    if (node === null || node === undefined || typeof node !== 'object') return node;
    if (Array.isArray(node)) {
      const items = [];
      for (const item of node) {
        items.push(await walk(item));
      }
      return items;
    }

    const record = node as Record<string, unknown>;

    // Is this a binary transfer offer?
    if (record._binaryTransfer === true && typeof record.endpoint === 'string') {
      const offer = record as unknown as BinaryTransferOffer;

      if (!existsSync(BINARY_DIR)) {
        mkdirSync(BINARY_DIR, { recursive: true });
      }

      const ext = offer.contentType.startsWith('audio/wav') ? '.wav'
        : offer.contentType.startsWith('audio/ogg') ? '.ogg'
        : offer.contentType.startsWith('audio/mpeg') ? '.mp3'
        : offer.contentType.startsWith('audio/') ? '.audio'
        : offer.contentType === 'application/zip' ? '.zip'
        : '.bin';

      const filename = `${prefix}-${Date.now()}${ext}`;
      const filePath = join(BINARY_DIR, filename);

      try {
        // Connect to the stream server
        const conn = await connectToStream(offer.endpoint, {
          connectionTimeoutMs: 10_000,
        });

        // Collect binary frames
        const chunks: Buffer[] = [];
        let done = false;

        await new Promise<void>((resolve, reject) => {
          const timeout = setTimeout(() => {
            conn.close();
            reject(new Error('binary transfer timed out after 60s'));
          }, 60_000);

          conn.on('frame', (data: unknown) => {
            if (Buffer.isBuffer(data) || data instanceof Uint8Array) {
              chunks.push(Buffer.from(data));
            }
          });

          conn.on('control', (ctrl: string) => {
            if (ctrl === 'end') {
              done = true;
              clearTimeout(timeout);
              conn.close();
              resolve();
            }
          });

          conn.on('close', () => {
            clearTimeout(timeout);
            if (!done) {
              // Connection closed before 'end' signal — still try to use what we got
              if (chunks.length > 0) {
                resolve();
              } else {
                reject(new Error('stream closed before any data received'));
              }
            }
          });

          conn.on('error', (err: Error) => {
            clearTimeout(timeout);
            reject(err);
          });
        });

        // Write collected data to file
        const fullBuffer = Buffer.concat(chunks);
        writeFileSync(filePath, fullBuffer);

        console.log(`[binary-transfer] received ${fullBuffer.byteLength} bytes → ${filePath}`);

        const result: BinaryTransferResult = {
          _file: filePath,
          contentType: offer.contentType,
          sizeBytes: fullBuffer.byteLength,
        };
        return result;
      } catch (err) {
        console.error(`[binary-transfer] failed to receive from ${offer.endpoint}:`, (err as Error).message);
        // Fall back to returning the offer info so the agent knows what happened
        return {
          _transferFailed: true,
          error: (err as Error).message,
          contentType: offer.contentType,
          sizeBytes: offer.sizeBytes,
          endpoint: offer.endpoint,
        };
      }
    }

    // Recurse into nested objects
    const result: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(record)) {
      result[key] = await walk(value);
    }
    return result;
  }

  return walk(obj);
}
