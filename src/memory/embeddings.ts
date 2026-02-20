/**
 * src/memory/embeddings.ts
 *
 * Embedding provider that delegates to a worker thread.
 *
 * Model: Xenova/all-MiniLM-L6-v2
 *   - 384-dimensional output
 *   - ~23MB download, cached after first use
 *   - Runs on CPU in a worker thread — never blocks the main event loop
 *
 * Design:
 * - The worker thread is spawned lazily on first embed/embedBatch call.
 * - The ONNX model loads lazily inside the worker on first request.
 * - Requests are serialized via a pending-request map keyed by random ID.
 * - The worker stays alive for the lifetime of the provider (warm inference).
 * - dispose() terminates the worker and rejects any pending requests.
 */

import * as path from 'node:path';
import * as fs from 'node:fs';
import { Worker } from 'node:worker_threads';
import { fileURLToPath } from 'node:url';

// ─── Worker path resolution ───────────────────────────────────────────────────

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

function resolveWorkerPath(): string {
  // Sibling .js file (production — both in dist/)
  const sibling = path.join(__dirname, 'embedding-worker.js');
  if (fs.existsSync(sibling)) return sibling;

  // From src/, look in dist/
  const fromDist = path.resolve(__dirname, '../../dist/memory/embedding-worker.js');
  if (fs.existsSync(fromDist)) return fromDist;

  // Last resort: assume sibling
  return sibling;
}

const WORKER_PATH = resolveWorkerPath();

// ─── Types ────────────────────────────────────────────────────────────────────

interface PendingRequest {
  resolve: (embeddings: number[][]) => void;
  reject: (error: Error) => void;
}

interface WorkerResultMessage {
  type: 'result';
  id: string;
  embeddings: number[][];
}

interface WorkerErrorMessage {
  type: 'error';
  id: string;
  error: string;
}

interface WorkerReadyMessage {
  type: 'ready';
}

type WorkerMessage = WorkerResultMessage | WorkerErrorMessage | WorkerReadyMessage;

// ─── EmbeddingProvider ────────────────────────────────────────────────────────

export class EmbeddingProvider {
  private worker: Worker | null = null;
  private pending = new Map<string, PendingRequest>();
  private idCounter = 0;

  /**
   * Lazily spawn the worker thread and wire up message handling.
   */
  private ensureWorker(): Worker {
    if (this.worker !== null) return this.worker;

    this.worker = new Worker(WORKER_PATH);

    this.worker.on('message', (msg: WorkerMessage) => {
      if (msg.type === 'ready') return; // Worker alive signal — nothing to do

      const req = this.pending.get(msg.id);
      if (!req) return; // Orphaned response — ignore
      this.pending.delete(msg.id);

      if (msg.type === 'result') {
        req.resolve(msg.embeddings);
      } else {
        req.reject(new Error(`Embedding worker error: ${msg.error}`));
      }
    });

    this.worker.on('error', (err: Error) => {
      console.error('[embeddings] worker error:', err.message);
      // Reject all pending requests
      for (const [id, req] of this.pending) {
        req.reject(new Error(`Embedding worker crashed: ${err.message}`));
        this.pending.delete(id);
      }
      this.worker = null; // Will re-spawn on next call
    });

    this.worker.on('exit', (code) => {
      if (code !== 0) {
        console.warn(`[embeddings] worker exited with code ${code}`);
        // Reject all pending
        for (const [id, req] of this.pending) {
          req.reject(new Error(`Embedding worker exited with code ${code}`));
          this.pending.delete(id);
        }
      }
      this.worker = null;
    });

    // Don't let the worker keep the process alive during shutdown
    this.worker.unref();

    return this.worker;
  }

  /**
   * Send texts to the worker and wait for embeddings.
   */
  private async embedViaWorker(texts: string[]): Promise<number[][]> {
    const worker = this.ensureWorker();
    const id = `emb-${++this.idCounter}`;

    return new Promise<number[][]>((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      worker.postMessage({ type: 'embed', id, texts });
    });
  }

  /**
   * Embed a single text string.
   * Returns a 384-dimensional float array.
   */
  async embed(text: string): Promise<number[]> {
    const results = await this.embedViaWorker([text]);
    return results[0]!;
  }

  /**
   * Batch embed multiple texts for indexing efficiency.
   * Returns one embedding per input text, in the same order.
   */
  async embedBatch(texts: string[]): Promise<number[][]> {
    if (texts.length === 0) return [];
    return this.embedViaWorker(texts);
  }

  /**
   * Terminate the worker thread and reject any pending requests.
   * Called during shutdown to clean up resources.
   */
  dispose(): void {
    if (this.worker) {
      this.worker.terminate();
      this.worker = null;
    }
    for (const [id, req] of this.pending) {
      req.reject(new Error('EmbeddingProvider disposed'));
      this.pending.delete(id);
    }
  }
}
