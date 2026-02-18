/**
 * src/memory/types.ts
 *
 * Shared types for the memory subsystem.
 *
 * MemorySearchResult — what callers get back from a semantic search.
 * VectorEntry — what the vector store holds internally.
 */

// ─── Search Result ────────────────────────────────────────────────────────────

/**
 * A single result from a semantic memory search.
 *
 * path      — workspace-relative path to the source file (e.g. "MEMORY.md")
 * startLine — 1-indexed line where this chunk begins
 * endLine   — 1-indexed line where this chunk ends (inclusive)
 * score     — cosine similarity in [0, 1]; higher = more relevant
 * snippet   — the actual text content of the chunk
 */
export interface MemorySearchResult {
  path: string;
  startLine: number;
  endLine: number;
  score: number;
  snippet: string;
}

// ─── Vector Entry ─────────────────────────────────────────────────────────────

/**
 * A single indexed document chunk stored in the vector store.
 *
 * id        — unique identifier: "relPath:startLine-endLine"
 * path      — workspace-relative path to source file
 * startLine — 1-indexed starting line
 * endLine   — 1-indexed ending line (inclusive)
 * text      — raw chunk text (used to produce the snippet in search results)
 * embedding — float32 embedding vector (384-dim for MiniLM-L6-v2)
 */
export interface VectorEntry {
  id: string;
  path: string;
  startLine: number;
  endLine: number;
  text: string;
  embedding: number[];
}
