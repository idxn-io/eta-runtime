/**
 * src/memory/memory-service-client.ts
 *
 * HTTP client for the out-of-process memory service (memory-service.py).
 *
 * Replaces the in-process ONNX EmbeddingProvider + VectorStore with HTTP calls
 * to a standalone Python service that handles SQLite FTS5 + vector search.
 *
 * The service runs as a systemd user unit (eta-memory.service) on localhost:9321.
 * If the service is down, all operations degrade gracefully (return empty results,
 * log warnings) rather than crashing the runtime.
 *
 * Protocol: JSON over HTTP on localhost.
 * Endpoints used:
 *   POST /search    { query, maxResults, minScore }       → hybrid search results
 *   POST /reindex   { path, content }                     → re-index a single file
 *   POST /index-all { files: [{path, content}] }          → batch index
 *   GET  /health                                          → status check
 */

import type { MemorySearchResult } from './types.js';

// ─── Constants ────────────────────────────────────────────────────────────────

const DEFAULT_BASE_URL = process.env.MEMORY_SERVICE_URL ?? 'http://127.0.0.1:9321';
const REQUEST_TIMEOUT_MS = 30_000; // 30s for search (model may need to load)
const INDEX_TIMEOUT_MS = 60_000;   // 60s for indexing (batch can be slow)

// ─── MemoryServiceClient ──────────────────────────────────────────────────────

export class MemoryServiceClient {
  private readonly baseUrl: string;
  private available: boolean | null = null; // null = not yet checked

  constructor(baseUrl?: string) {
    this.baseUrl = baseUrl ?? DEFAULT_BASE_URL;
  }

  /**
   * Check if the memory service is reachable.
   * Caches the result after first successful check.
   * Re-checks on failure (service may have restarted).
   */
  async isAvailable(): Promise<boolean> {
    try {
      const res = await this.fetch('/health', 'GET', undefined, 5_000);
      this.available = res.status === 'ok';
      return this.available;
    } catch {
      this.available = false;
      return false;
    }
  }

  /**
   * Semantic + full-text hybrid search over indexed memory files.
   * Returns results ranked by blended score.
   *
   * Falls back to empty results if the service is unavailable.
   */
  async search(
    query: string,
    options?: { maxResults?: number; minScore?: number },
  ): Promise<MemorySearchResult[]> {
    try {
      const body = {
        query,
        maxResults: options?.maxResults ?? 10,
        minScore: options?.minScore ?? 0.3,
      };

      const res = await this.fetch('/search', 'POST', body, REQUEST_TIMEOUT_MS);

      // Map service response to MemorySearchResult[]
      const results: MemorySearchResult[] = (res.results ?? []).map((r: any) => ({
        path: r.path,
        startLine: r.startLine,
        endLine: r.endLine,
        score: r.score,
        snippet: r.text,
      }));

      return results;
    } catch (err) {
      console.warn(`[memory-client] search failed: ${String(err)}`);
      return [];
    }
  }

  /**
   * Re-index a single file after a write.
   * Sends the file path and full content to the service.
   *
   * Fire-and-forget safe — failure is logged but doesn't propagate.
   */
  async reindex(relPath: string, content: string): Promise<number> {
    try {
      const res = await this.fetch('/reindex', 'POST', { path: relPath, content }, INDEX_TIMEOUT_MS);
      return res.chunks ?? 0;
    } catch (err) {
      console.warn(`[memory-client] reindex failed for '${relPath}': ${String(err)}`);
      return 0;
    }
  }

  /**
   * Batch index multiple files at once (used at boot).
   * Returns total files and chunks indexed.
   */
  async indexAll(files: Array<{ path: string; content: string }>): Promise<{ files: number; chunks: number }> {
    try {
      const res = await this.fetch('/index-all', 'POST', { files }, INDEX_TIMEOUT_MS);
      return { files: res.files ?? 0, chunks: res.chunks ?? 0 };
    } catch (err) {
      console.warn(`[memory-client] indexAll failed: ${String(err)}`);
      return { files: 0, chunks: 0 };
    }
  }

  /**
   * Get health status from the service.
   */
  async health(): Promise<{ status: string; files: number; chunks: number; modelLoaded: boolean } | null> {
    try {
      const res = await this.fetch('/health', 'GET', undefined, 5_000);
      return {
        status: res.status,
        files: res.files,
        chunks: res.chunks,
        modelLoaded: res.model_loaded,
      };
    } catch {
      return null;
    }
  }

  // ─── Internal ───────────────────────────────────────────────────────────────

  private async fetch(
    endpoint: string,
    method: 'GET' | 'POST',
    body?: unknown,
    timeoutMs?: number,
  ): Promise<any> {
    const url = `${this.baseUrl}${endpoint}`;
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), timeoutMs ?? REQUEST_TIMEOUT_MS);

    try {
      const options: RequestInit = {
        method,
        signal: controller.signal,
        headers: body ? { 'Content-Type': 'application/json' } : undefined,
        body: body ? JSON.stringify(body) : undefined,
      };

      const response = await globalThis.fetch(url, options);

      if (!response.ok) {
        const text = await response.text().catch(() => 'unknown');
        throw new Error(`HTTP ${response.status}: ${text}`);
      }

      return await response.json();
    } finally {
      clearTimeout(timeout);
    }
  }
}
