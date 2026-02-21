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

// ─── Service client (replaces in-process ONNX) ───────────────────────────────
export { MemoryServiceClient } from './memory-service-client.js';

// ─── Tool factories ──────────────────────────────────────────────────────────
export { createMemoryTools, createMemoryToolsWithService } from './tools.js';
