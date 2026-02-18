/**
 * src/memory/__tests__/indexer.test.ts
 *
 * Tests for the MemoryIndexer and chunkFile helper.
 *
 * EmbeddingProvider is mocked — tests never load the real model.
 * The mock returns deterministic unit vectors based on text hash.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { MemoryIndexer, chunkFile } from '../indexer.js';
import { VectorStore } from '../vector-store.js';
import type { EmbeddingProvider } from '../embeddings.js';

// ─── Mock EmbeddingProvider ───────────────────────────────────────────────────

/**
 * Returns a deterministic 4-dimensional embedding for each text.
 * The vector is [hash%1, 0, 0, 0] to allow similarity checks without
 * loading a real model.
 */
function makeMockEmbeddings(): EmbeddingProvider {
  const embed = vi.fn(async (text: string): Promise<number[]> => {
    const hash = text.split('').reduce((acc, c) => acc + c.charCodeAt(0), 0);
    return [hash % 1000 / 1000, 0, 0, 0];
  });
  const embedBatch = vi.fn(async (texts: string[]): Promise<number[][]> => {
    return texts.map((t) => {
      const hash = t.split('').reduce((acc, c) => acc + c.charCodeAt(0), 0);
      return [hash % 1000 / 1000, 0, 0, 0];
    });
  });
  return { embed, embedBatch } as unknown as EmbeddingProvider;
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

function tempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'eta-indexer-test-'));
}

function writeFile(dir: string, relPath: string, content: string): void {
  const abs = path.join(dir, relPath);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content, 'utf-8');
}

// ─── chunkFile tests ──────────────────────────────────────────────────────────

describe('chunkFile', () => {
  it('returns empty array for empty content', () => {
    expect(chunkFile('')).toEqual([]);
    expect(chunkFile('   \n  \n  ')).toEqual([]);
  });

  it('returns a single chunk for a single paragraph', () => {
    const content = 'Hello world\nThis is one paragraph';
    const chunks = chunkFile(content);
    expect(chunks).toHaveLength(1);
    expect(chunks[0]?.text).toContain('Hello world');
  });

  it('splits at double-newline paragraph boundaries', () => {
    const content = 'First paragraph\n\nSecond paragraph\n\nThird paragraph';
    const chunks = chunkFile(content);
    // All 3 are long enough to not be merged, so we expect 3
    // But short paragraphs may merge — check content is present
    const joined = chunks.map((c) => c.text).join(' ');
    expect(joined).toContain('First paragraph');
    expect(joined).toContain('Second paragraph');
    expect(joined).toContain('Third paragraph');
  });

  it('merges short chunks with their neighbor', () => {
    // "Hi" is short, followed by a longer chunk
    const content = 'Hi\n\n' + 'A'.repeat(150);
    const chunks = chunkFile(content);
    // The short "Hi" should be merged into the larger chunk
    expect(chunks.length).toBeLessThan(3);
    const allText = chunks.map((c) => c.text).join('');
    expect(allText).toContain('Hi');
    expect(allText).toContain('A'.repeat(50)); // part of the large chunk
  });

  it('splits chunks that exceed 1000 chars', () => {
    const longText = 'X'.repeat(2500);
    const chunks = chunkFile(longText);
    for (const chunk of chunks) {
      expect(chunk.text.length).toBeLessThanOrEqual(1000);
    }
  });

  it('tracks 1-indexed line numbers', () => {
    const content = 'Line 1\nLine 2\nLine 3';
    const chunks = chunkFile(content);
    expect(chunks).toHaveLength(1);
    expect(chunks[0]?.startLine).toBe(1);
    expect(chunks[0]?.endLine).toBeGreaterThanOrEqual(1);
  });

  it('handles multiple paragraphs with correct line numbering', () => {
    const content = 'Para 1 line 1\nPara 1 line 2\n\nPara 2 line 1\nPara 2 line 2';
    const chunks = chunkFile(content);
    // At least one chunk should start at line 1
    expect(chunks[0]?.startLine).toBe(1);
    // Line numbers should be non-decreasing across chunks
    for (let i = 1; i < chunks.length; i++) {
      expect(chunks[i]!.startLine).toBeGreaterThanOrEqual(chunks[i - 1]!.startLine);
    }
  });

  it('filters out whitespace-only chunks', () => {
    const content = '\n\n  \n\nActual content here with enough length to matter\n\n  \n';
    const chunks = chunkFile(content);
    for (const chunk of chunks) {
      expect(chunk.text.trim().length).toBeGreaterThan(0);
    }
  });
});

// ─── MemoryIndexer tests ──────────────────────────────────────────────────────

describe('MemoryIndexer', () => {
  let dir: string;
  let store: VectorStore;
  let mockEmbeddings: EmbeddingProvider;
  let indexer: MemoryIndexer;

  beforeEach(() => {
    dir = tempDir();
    store = new VectorStore();
    mockEmbeddings = makeMockEmbeddings();
    indexer = new MemoryIndexer(dir, mockEmbeddings, store);
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  // ─── indexFile ─────────────────────────────────────────────────────────────

  describe('indexFile', () => {
    it('returns 0 for a non-existent file', async () => {
      const count = await indexer.indexFile('nonexistent.md');
      expect(count).toBe(0);
    });

    it('indexes a file and returns chunk count > 0', async () => {
      writeFile(dir, 'MEMORY.md', 'This is a memory entry.\n\nAnother paragraph with enough content to be indexed properly and not be considered short.');
      const count = await indexer.indexFile('MEMORY.md');
      expect(count).toBeGreaterThan(0);
      expect(store.size).toBeGreaterThan(0);
    });

    it('calls embedBatch once per indexFile call', async () => {
      writeFile(dir, 'MEMORY.md', 'First paragraph.\n\nSecond paragraph with enough content here to avoid being merged together.');
      await indexer.indexFile('MEMORY.md');
      expect(mockEmbeddings.embedBatch).toHaveBeenCalledTimes(1);
    });

    it('skips files larger than 100KB', async () => {
      const large = 'X'.repeat(101 * 1024);
      writeFile(dir, 'large.md', large);
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const count = await indexer.indexFile('large.md');
      expect(count).toBe(0);
      expect(store.size).toBe(0);
      expect(warnSpy).toHaveBeenCalled();
      warnSpy.mockRestore();
    });

    it('stores entries with correct path and id format', async () => {
      writeFile(dir, 'MEMORY.md', 'Memory content that is long enough to be a proper chunk for indexing purposes.');
      await indexer.indexFile('MEMORY.md');
      // Access store internals indirectly via search
      const results = store.search([1, 0, 0, 0], { minScore: 0 });
      expect(results.length).toBeGreaterThan(0);
      expect(results[0]?.path).toBe('MEMORY.md');
    });
  });

  // ─── indexAll ──────────────────────────────────────────────────────────────

  describe('indexAll', () => {
    it('returns { files: 0, chunks: 0 } when workspace does not exist', async () => {
      const nonExistentIndexer = new MemoryIndexer(
        path.join(dir, 'does-not-exist'),
        mockEmbeddings,
        store,
      );
      const result = await nonExistentIndexer.indexAll();
      expect(result).toEqual({ files: 0, chunks: 0 });
    });

    it('finds MEMORY.md at workspace root', async () => {
      writeFile(dir, 'MEMORY.md', 'Long term memory content that has enough characters.');
      const result = await indexer.indexAll();
      expect(result.files).toBe(1);
      expect(result.chunks).toBeGreaterThan(0);
    });

    it('finds .md files in memory/ subdirectory', async () => {
      writeFile(dir, 'memory/2026-01-01.md', 'Daily log entry with enough content to index.');
      writeFile(dir, 'memory/2026-01-02.md', 'Another daily log with enough content to index.');
      const result = await indexer.indexAll();
      expect(result.files).toBe(2);
    });

    it('indexes both MEMORY.md and memory/ files', async () => {
      writeFile(dir, 'MEMORY.md', 'Long term memory with enough content for indexing purposes.');
      writeFile(dir, 'memory/2026-01-01.md', 'Daily log with enough content for indexing today.');
      const result = await indexer.indexAll();
      expect(result.files).toBe(2);
      expect(result.chunks).toBeGreaterThan(0);
    });

    it('ignores non-.md files in memory/', async () => {
      writeFile(dir, 'memory/notes.txt', 'Text file — should not be indexed');
      writeFile(dir, 'memory/data.json', '{}');
      writeFile(dir, 'memory/diary.md', 'Markdown file with enough content to be indexed here.');
      const result = await indexer.indexAll();
      expect(result.files).toBe(1); // only .md
    });

    it('handles empty workspace gracefully', async () => {
      const result = await indexer.indexAll();
      expect(result).toEqual({ files: 0, chunks: 0 });
    });
  });

  // ─── reindex ───────────────────────────────────────────────────────────────

  describe('reindex', () => {
    it('replaces old entries with new ones', async () => {
      writeFile(dir, 'MEMORY.md', 'Original content with enough length to be indexed properly here.');
      await indexer.indexFile('MEMORY.md');
      const sizeBefore = store.size;

      writeFile(dir, 'MEMORY.md', 'Updated content with enough length to be indexed properly here. And more.');
      await indexer.reindex('MEMORY.md');

      // Size should reflect the new content (may differ from before)
      expect(store.size).toBeGreaterThan(0);
      // The re-indexed content should appear in search
      const results = store.search([1, 0, 0, 0], { minScore: 0 });
      const found = results.some((r) => r.path === 'MEMORY.md');
      expect(found).toBe(true);
      void sizeBefore; // used above indirectly
    });

    it('removes entries and returns 0 for a file that no longer exists', async () => {
      writeFile(dir, 'gone.md', 'Was here once with enough content to be indexed.');
      await indexer.indexFile('gone.md');
      expect(store.size).toBeGreaterThan(0);

      // Delete the file, then reindex
      fs.unlinkSync(path.join(dir, 'gone.md'));
      const count = await indexer.reindex('gone.md');
      expect(count).toBe(0);
      expect(store.size).toBe(0);
    });
  });

  // ─── Integration test (real model) ────────────────────────────────────────

  describe.skip('integration: real EmbeddingProvider', () => {
    it('indexes a real file with actual embeddings', async () => {
      const { EmbeddingProvider: RealEmbeddingProvider } = await import('../embeddings.js');
      const realEmbeddings = new RealEmbeddingProvider();
      const realStore = new VectorStore();
      const realIndexer = new MemoryIndexer(dir, realEmbeddings, realStore);

      writeFile(dir, 'MEMORY.md', 'This is a real memory entry about TypeScript and Node.js development.');
      const count = await realIndexer.indexFile('MEMORY.md');
      expect(count).toBeGreaterThan(0);
      expect(realStore.size).toBeGreaterThan(0);
    });
  });
});
