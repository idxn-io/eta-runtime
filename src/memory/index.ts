/**
 * src/memory/index.ts
 *
 * Public API barrel export for the memory subsystem.
 */

// ─── Types ────────────────────────────────────────────────────────────────────
export type { MemorySearchResult, VectorEntry } from './types.js';

// ─── Core classes ─────────────────────────────────────────────────────────────
export { EmbeddingProvider } from './embeddings.js';
export { VectorStore } from './vector-store.js';
export { MemoryIndexer } from './indexer.js';

// ─── Tool factory ─────────────────────────────────────────────────────────────
export { createMemoryTools } from './tools.js';
