/**
 * src/memory/vector-store.ts
 *
 * In-memory cosine similarity vector store.
 *
 * Design:
 * - No external DB. The memory corpus (a few dozen markdown files, chunked)
 *   is small enough to fit in RAM comfortably.
 * - Re-indexed on every boot — persistence is the files on disk, not the index.
 * - Cosine similarity: dot(a,b) / (|a| * |b|). Vectors from MiniLM are
 *   already L2-normalized, so this simplifies to dot(a,b).
 * - upsert() deduplicates by id — safe to call repeatedly without leaking.
 * - removeByPath() deletes all entries for a given file before re-indexing.
 */

import type { VectorEntry, MemorySearchResult } from './types.js';

// ─── Constants ────────────────────────────────────────────────────────────────

const DEFAULT_MAX_RESULTS = 10;
const DEFAULT_MIN_SCORE = 0.3;

// ─── VectorStore ──────────────────────────────────────────────────────────────

export class VectorStore {
  private entries: VectorEntry[] = [];

  /**
   * Add or replace entries in the store.
   * If an entry with the same id already exists, it is replaced.
   * Entries are matched by id — safe to call multiple times for the same file.
   */
  upsert(entries: VectorEntry[]): void {
    for (const incoming of entries) {
      const existingIdx = this.entries.findIndex((e) => e.id === incoming.id);
      if (existingIdx >= 0) {
        this.entries[existingIdx] = incoming;
      } else {
        this.entries.push(incoming);
      }
    }
  }

  /**
   * Remove all entries whose path starts with the given prefix.
   * Used to wipe a file's chunks before re-indexing it.
   *
   * Matching is exact path prefix (not substring), so passing "MEMORY.md"
   * removes entries for that file only, not "memory/2026-02-18.md".
   */
  removeByPath(pathPrefix: string): void {
    this.entries = this.entries.filter((e) => !e.path.startsWith(pathPrefix));
  }

  /**
   * Semantic search by cosine similarity.
   *
   * Since MiniLM-L6-v2 returns L2-normalized vectors, cosine similarity
   * reduces to a dot product, which is faster to compute.
   *
   * Results are sorted by score descending, filtered by minScore,
   * and truncated to maxResults.
   */
  search(
    queryEmbedding: number[],
    options?: {
      maxResults?: number;
      minScore?: number;
    },
  ): MemorySearchResult[] {
    const maxResults = options?.maxResults ?? DEFAULT_MAX_RESULTS;
    const minScore = options?.minScore ?? DEFAULT_MIN_SCORE;

    if (this.entries.length === 0 || queryEmbedding.length === 0) {
      return [];
    }

    const scored: Array<{ entry: VectorEntry; score: number }> = [];

    for (const entry of this.entries) {
      const score = dotProduct(queryEmbedding, entry.embedding);
      if (score >= minScore) {
        scored.push({ entry, score });
      }
    }

    // Sort by score descending
    scored.sort((a, b) => b.score - a.score);

    // Truncate and map to MemorySearchResult
    return scored.slice(0, maxResults).map(({ entry, score }) => ({
      path: entry.path,
      startLine: entry.startLine,
      endLine: entry.endLine,
      score,
      snippet: entry.text,
    }));
  }

  /**
   * Total number of indexed chunks.
   */
  get size(): number {
    return this.entries.length;
  }
}

// ─── Math helpers ─────────────────────────────────────────────────────────────

/**
 * Compute the dot product of two equal-length vectors.
 *
 * For L2-normalized vectors this equals cosine similarity.
 * Returns 0 if vectors have different lengths (defensive — should not happen
 * since all embeddings come from the same model with fixed output dimension).
 */
function dotProduct(a: number[], b: number[]): number {
  if (a.length !== b.length) return 0;
  let sum = 0;
  for (let i = 0; i < a.length; i++) {
    sum += a[i]! * b[i]!;
  }
  return sum;
}
