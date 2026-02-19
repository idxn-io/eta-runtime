/**
 * src/memory/indexer.ts
 *
 * Chunks memory files and indexes them into the VectorStore.
 *
 * Chunking strategy:
 * - Split file content by double-newline (paragraph boundaries)
 * - Merge consecutive short chunks (< 100 chars) with their neighbour
 * - Hard cap: chunks larger than 1000 chars are split further
 * - Track 1-indexed line numbers for each chunk
 * - Include ±1 line overlap via the line tracking (chunks share boundary lines)
 *
 * Files indexed:
 * - MEMORY.md (workspace root)
 * - All *.md files under memory/ subdirectory
 *
 * Safety limits:
 * - Skip files > 100KB (with a console.warn)
 * - Handle missing workspace directory gracefully (first boot)
 *
 * All paths passed in are workspace-relative; the indexer resolves them to
 * absolute paths before reading.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import * as crypto from 'node:crypto';
import type { EmbeddingProvider } from './embeddings.js';
import type { VectorStore } from './vector-store.js';
import type { VectorEntry } from './types.js';

// ─── Constants ────────────────────────────────────────────────────────────────

const MAX_FILE_BYTES = 100 * 1024; // 100KB
const MIN_CHUNK_CHARS = 100;
const MAX_CHUNK_CHARS = 1000;

// ─── Embedding Cache ──────────────────────────────────────────────────────────

interface CachedFileEntry {
  hash: string;
  entries: VectorEntry[];
}

interface EmbeddingCache {
  version: 1;
  files: Record<string, CachedFileEntry>;
}

function hashContent(content: string): string {
  return crypto.createHash('sha256').update(content).digest('hex').slice(0, 16);
}

function loadCache(cachePath: string): EmbeddingCache {
  try {
    if (fs.existsSync(cachePath)) {
      const raw = fs.readFileSync(cachePath, 'utf-8');
      const parsed = JSON.parse(raw);
      if (parsed.version === 1) return parsed;
    }
  } catch { /* corrupt cache — start fresh */ }
  return { version: 1, files: {} };
}

function saveCache(cachePath: string, cache: EmbeddingCache): void {
  try {
    const dir = path.dirname(cachePath);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(cachePath, JSON.stringify(cache));
  } catch (err) {
    console.warn('[memory] failed to save embedding cache:', String(err));
  }
}

// ─── Chunk ────────────────────────────────────────────────────────────────────

interface Chunk {
  text: string;
  startLine: number; // 1-indexed
  endLine: number;   // 1-indexed, inclusive
}

// ─── MemoryIndexer ────────────────────────────────────────────────────────────

export class MemoryIndexer {
  private readonly cachePath: string;
  private cache: EmbeddingCache;

  constructor(
    private readonly workspaceDir: string,
    private readonly embeddings: EmbeddingProvider,
    private readonly store: VectorStore,
    cacheDir?: string,
  ) {
    const dir = cacheDir ?? path.resolve(workspaceDir, '.embedding-cache');
    this.cachePath = path.resolve(dir, 'embeddings.json');
    this.cache = loadCache(this.cachePath);
  }

  /**
   * Index a single file by workspace-relative path.
   *
   * 1. Resolve to absolute path
   * 2. Read and chunk the file
   * 3. Embed all chunks in one batch
   * 4. Upsert into the vector store
   *
   * Returns the number of chunks indexed.
   */
  async indexFile(relPath: string): Promise<number> {
    const absPath = path.resolve(this.workspaceDir, relPath);

    if (!fs.existsSync(absPath)) {
      return 0;
    }

    const stat = fs.statSync(absPath);
    if (stat.size > MAX_FILE_BYTES) {
      console.warn(`[memory] skipping large file (${stat.size} bytes): ${relPath}`);
      return 0;
    }

    const content = fs.readFileSync(absPath, 'utf-8');
    const hash = hashContent(content);

    // Check cache — if file hasn't changed, load cached embeddings
    const cached = this.cache.files[relPath];
    if (cached && cached.hash === hash && cached.entries.length > 0) {
      this.store.upsert(cached.entries);
      return cached.entries.length;
    }

    // File changed or not cached — re-embed
    const chunks = chunkFile(content);
    if (chunks.length === 0) return 0;

    const texts = chunks.map((c) => c.text);
    const embeddings = await this.embeddings.embedBatch(texts);

    const entries: VectorEntry[] = chunks.map((chunk, i) => ({
      id: `${relPath}:${chunk.startLine}-${chunk.endLine}`,
      path: relPath,
      startLine: chunk.startLine,
      endLine: chunk.endLine,
      text: chunk.text,
      embedding: embeddings[i]!,
    }));

    this.store.upsert(entries);

    // Update cache
    this.cache.files[relPath] = { hash, entries };

    return chunks.length;
  }

  /**
   * Index all memory files:
   * - MEMORY.md at workspace root
   * - All *.md files under memory/ subdirectory
   *
   * Returns { files, chunks } counts.
   *
   * Handles missing workspace or memory/ directory gracefully — first boot
   * may not have any memory files yet.
   */
  async indexAll(): Promise<{ files: number; chunks: number }> {
    if (!fs.existsSync(this.workspaceDir)) {
      return { files: 0, chunks: 0 };
    }

    const relPaths: string[] = [];

    // Always try MEMORY.md
    const memoryMd = 'MEMORY.md';
    if (fs.existsSync(path.resolve(this.workspaceDir, memoryMd))) {
      relPaths.push(memoryMd);
    }

    // Collect all *.md files under memory/
    const memoryDir = path.resolve(this.workspaceDir, 'memory');
    if (fs.existsSync(memoryDir) && fs.statSync(memoryDir).isDirectory()) {
      const entries = fs.readdirSync(memoryDir, { withFileTypes: true });
      for (const entry of entries) {
        if (entry.isFile() && entry.name.endsWith('.md')) {
          relPaths.push(path.posix.join('memory', entry.name));
        }
      }
    }

    let totalChunks = 0;
    let cachedFiles = 0;
    for (const relPath of relPaths) {
      const cached = this.cache.files[relPath];
      const absPath = path.resolve(this.workspaceDir, relPath);
      const content = fs.existsSync(absPath) ? fs.readFileSync(absPath, 'utf-8') : '';
      const hash = hashContent(content);
      const wasCached = cached && cached.hash === hash;

      const chunks = await this.indexFile(relPath);
      totalChunks += chunks;
      if (wasCached) cachedFiles++;
    }

    // Persist cache to disk
    saveCache(this.cachePath, this.cache);

    if (cachedFiles > 0) {
      console.log(`[memory] ${cachedFiles}/${relPaths.length} files loaded from cache`);
    }

    return { files: relPaths.length, chunks: totalChunks };
  }

  /**
   * Re-index a single file: remove its existing vector store entries
   * then re-embed and re-insert.
   *
   * Called automatically by memory_write tool after each write.
   * Returns the new chunk count.
   */
  async reindex(relPath: string): Promise<number> {
    this.store.removeByPath(relPath);
    // Invalidate cache for this file so indexFile re-embeds it
    delete this.cache.files[relPath];
    const chunks = await this.indexFile(relPath);
    // Persist updated cache
    saveCache(this.cachePath, this.cache);
    return chunks;
  }
}

// ─── Chunking ─────────────────────────────────────────────────────────────────

/**
 * Split file content into chunks at paragraph boundaries (double newline),
 * track 1-indexed line numbers, merge short chunks, and cap at MAX_CHUNK_CHARS.
 *
 * Returns an array of Chunk objects with text, startLine, endLine.
 */
export function chunkFile(content: string): Chunk[] {
  if (!content.trim()) return [];

  const lines = content.split('\n');
  const totalLines = lines.length;

  // Split by double newline to get paragraphs, tracking line offsets
  const paragraphs = splitIntoParagraphs(lines, totalLines);

  // Merge short paragraphs with their neighbors
  const merged = mergeShortChunks(paragraphs);

  // Split any chunks that still exceed MAX_CHUNK_CHARS
  const chunks: Chunk[] = [];
  for (const chunk of merged) {
    if (chunk.text.length > MAX_CHUNK_CHARS) {
      chunks.push(...splitLargeChunk(chunk));
    } else {
      chunks.push(chunk);
    }
  }

  return chunks.filter((c) => c.text.trim().length > 0);
}

/**
 * Split content lines into paragraph chunks at double-newline boundaries.
 * Each chunk tracks its 1-indexed start and end lines.
 */
function splitIntoParagraphs(lines: string[], totalLines: number): Chunk[] {
  const result: Chunk[] = [];
  let chunkStart = 0; // 0-indexed into lines
  let inBlankRun = false;

  for (let i = 0; i <= totalLines; i++) {
    const line = i < totalLines ? lines[i]! : '';
    const isBlank = line.trim() === '';

    if (isBlank && !inBlankRun && i > chunkStart) {
      // End of a paragraph
      const chunkLines = lines.slice(chunkStart, i);
      const text = chunkLines.join('\n').trim();
      if (text) {
        result.push({
          text,
          startLine: chunkStart + 1, // convert to 1-indexed
          endLine: i,                // last non-blank line (1-indexed)
        });
      }
      inBlankRun = true;
    } else if (!isBlank) {
      if (inBlankRun) {
        chunkStart = i; // new paragraph starts here
      }
      inBlankRun = false;
    }
  }

  // Handle last paragraph if file doesn't end with blank line
  if (!inBlankRun && chunkStart < totalLines) {
    const chunkLines = lines.slice(chunkStart, totalLines);
    const text = chunkLines.join('\n').trim();
    if (text) {
      result.push({
        text,
        startLine: chunkStart + 1,
        endLine: totalLines,
      });
    }
  }

  return result;
}

/**
 * Merge short chunks (below MIN_CHUNK_CHARS) with their predecessor.
 * This prevents tiny chunks like a single heading from polluting search results.
 */
function mergeShortChunks(chunks: Chunk[]): Chunk[] {
  if (chunks.length === 0) return [];

  const result: Chunk[] = [chunks[0]!];

  for (let i = 1; i < chunks.length; i++) {
    const current = chunks[i]!;
    const last = result[result.length - 1]!;

    if (last.text.length < MIN_CHUNK_CHARS || current.text.length < MIN_CHUNK_CHARS) {
      // Merge: combine text with newline separator, extend endLine
      result[result.length - 1] = {
        text: last.text + '\n\n' + current.text,
        startLine: last.startLine,
        endLine: current.endLine,
      };
    } else {
      result.push(current);
    }
  }

  return result;
}

/**
 * Split an oversized chunk (> MAX_CHUNK_CHARS) by character count.
 * Line number tracking is approximate for sub-line splits: we distribute
 * lines proportionally across the sub-chunks.
 */
function splitLargeChunk(chunk: Chunk): Chunk[] {
  const text = chunk.text;
  const result: Chunk[] = [];
  let offset = 0;
  const totalLines = chunk.endLine - chunk.startLine + 1;

  while (offset < text.length) {
    const end = Math.min(offset + MAX_CHUNK_CHARS, text.length);
    const subText = text.slice(offset, end).trim();
    if (!subText) {
      offset = end;
      continue;
    }

    // Estimate line numbers proportionally
    const startFrac = offset / text.length;
    const endFrac = end / text.length;
    const startLine = chunk.startLine + Math.floor(startFrac * totalLines);
    const endLine = Math.min(
      chunk.startLine + Math.floor(endFrac * totalLines),
      chunk.endLine,
    );

    result.push({ text: subText, startLine, endLine });
    offset = end;
  }

  return result;
}
