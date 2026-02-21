/**
 * src/memory/__tests__/tools.test.ts
 *
 * Tests for the four memory management tools.
 * EmbeddingProvider is mocked — never loads the real model.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { EventBus } from '../../core/event-bus.js';
import { VectorStore } from '../vector-store.js';
import { MemoryIndexer } from '../indexer.js';
import { createMemoryTools } from '../tools.js';
import type { EmbeddingProvider } from '../embeddings.js';
import type { ToolContext, ToolDefinition } from '../../tools/types.js';

// ─── Mock EmbeddingProvider ───────────────────────────────────────────────────

function makeMockEmbeddings(): EmbeddingProvider {
  const embed = vi.fn(async (_text: string): Promise<number[]> => [1, 0, 0, 0]);
  const embedBatch = vi.fn(async (texts: string[]): Promise<number[][]> =>
    texts.map(() => [1, 0, 0, 0]),
  );
  return { embed, embedBatch } as unknown as EmbeddingProvider;
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

function tempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'eta-memory-tools-test-'));
}

function makeContext(workspaceDir: string): ToolContext {
  return {
    sessionKey: 'test-session',
    workspaceDir,
    bus: new EventBus(),
  };
}

function writeFile(dir: string, relPath: string, content: string): void {
  const abs = path.join(dir, relPath);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content, 'utf-8');
}

// ─── Setup ────────────────────────────────────────────────────────────────────

describe('memory tools', () => {
  let dir: string;
  let ctx: ToolContext;
  let store: VectorStore;
  let mockEmbeddings: EmbeddingProvider;
  let indexer: MemoryIndexer;
  let tools: Record<string, ToolDefinition>;

  beforeEach(() => {
    dir = tempDir();
    ctx = makeContext(dir);
    store = new VectorStore();
    mockEmbeddings = makeMockEmbeddings();
    indexer = new MemoryIndexer(dir, mockEmbeddings, store);
    const list = createMemoryTools(mockEmbeddings, store, indexer);
    tools = Object.fromEntries(list.map((t) => [t.name, t]));
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  // ─── memory_search ─────────────────────────────────────────────────────────

  describe('memory_search', () => {
    it('returns success with empty results when store is empty', async () => {
      const result = await tools['memory_search']!.handler({ query: 'anything' }, ctx);
      expect(result.status).toBe('success');
      expect((result.data as { results: unknown[] }).results).toEqual([]);
    });

    it('returns results when store has matching entries', async () => {
      // Pre-populate the store
      store.upsert([
        {
          id: 'MEMORY.md:1-5',
          path: 'MEMORY.md',
          startLine: 1,
          endLine: 5,
          text: 'TypeScript development notes',
          embedding: [1, 0, 0, 0],
        },
      ]);

      const result = await tools['memory_search']!.handler(
        { query: 'TypeScript notes' },
        ctx,
      );
      expect(result.status).toBe('success');
      const data = result.data as { results: Array<{ path: string; score: number; snippet: string }> };
      expect(data.results.length).toBeGreaterThan(0);
      expect(data.results[0]?.path).toBe('MEMORY.md');
    });

    it('respects maxResults parameter', async () => {
      // Add 5 entries
      for (let i = 0; i < 5; i++) {
        store.upsert([{
          id: `f${i}.md:1-5`,
          path: `f${i}.md`,
          startLine: 1,
          endLine: 5,
          text: `content ${i}`,
          embedding: [1, 0, 0, 0],
        }]);
      }
      const result = await tools['memory_search']!.handler(
        { query: 'content', maxResults: 2 },
        ctx,
      );
      expect(result.status).toBe('success');
      expect((result.data as { results: unknown[] }).results.length).toBeLessThanOrEqual(2);
    });

    it('returns error for empty query', async () => {
      const result = await tools['memory_search']!.handler({ query: '' }, ctx);
      expect(result.status).toBe('error');
    });

    it('passes minScore to vector store', async () => {
      store.upsert([{
        id: 'a.md:1-5',
        path: 'a.md',
        startLine: 1,
        endLine: 5,
        text: 'low relevance',
        embedding: [0, 1, 0, 0], // orthogonal to query [1,0,0,0]
      }]);
      // High minScore should filter out orthogonal entry
      const result = await tools['memory_search']!.handler(
        { query: 'test', minScore: 0.9 },
        ctx,
      );
      expect(result.status).toBe('success');
      expect((result.data as { results: unknown[] }).results).toHaveLength(0);
    });
  });

  // ─── memory_read ───────────────────────────────────────────────────────────

  describe('memory_read', () => {
    it('reads a full file', async () => {
      writeFile(dir, 'MEMORY.md', 'Line 1\nLine 2\nLine 3');
      const result = await tools['memory_read']!.handler({ path: 'MEMORY.md' }, ctx);
      expect(result.status).toBe('success');
      const data = result.data as { content: string; path: string; totalLines: number };
      expect(data.content).toContain('Line 1');
      expect(data.content).toContain('Line 3');
      expect(data.path).toBe('MEMORY.md');
      expect(data.totalLines).toBe(3);
    });

    it('reads a slice with from and lines', async () => {
      writeFile(dir, 'MEMORY.md', 'Line 1\nLine 2\nLine 3\nLine 4\nLine 5');
      const result = await tools['memory_read']!.handler(
        { path: 'MEMORY.md', from: 2, lines: 2 },
        ctx,
      );
      expect(result.status).toBe('success');
      const data = result.data as { content: string };
      expect(data.content).toContain('Line 2');
      expect(data.content).toContain('Line 3');
      expect(data.content).not.toContain('Line 1');
      expect(data.content).not.toContain('Line 5');
    });

    it('returns error for non-existent file', async () => {
      const result = await tools['memory_read']!.handler(
        { path: 'nonexistent.md' },
        ctx,
      );
      expect(result.status).toBe('error');
      expect(result.error).toContain('not found');
    });

    it('returns error for absolute path', async () => {
      const result = await tools['memory_read']!.handler(
        { path: '/etc/passwd' },
        ctx,
      );
      expect(result.status).toBe('error');
    });

    it('reads a file in memory/ subdirectory', async () => {
      writeFile(dir, 'memory/2026-02-18.md', '# Daily Log\n\nToday I did things.');
      const result = await tools['memory_read']!.handler(
        { path: 'memory/2026-02-18.md' },
        ctx,
      );
      expect(result.status).toBe('success');
      expect((result.data as { content: string }).content).toContain('Daily Log');
    });

    it('returns totalLines in response', async () => {
      writeFile(dir, 'MEMORY.md', 'a\nb\nc\nd\ne');
      const result = await tools['memory_read']!.handler({ path: 'MEMORY.md' }, ctx);
      expect((result.data as { totalLines: number }).totalLines).toBe(5);
    });
  });

  // ─── memory_write ──────────────────────────────────────────────────────────

  describe('memory_write', () => {
    it('creates a new file in append mode (default)', async () => {
      const result = await tools['memory_write']!.handler(
        { path: 'memory/new.md', content: 'Hello memory' },
        ctx,
      );
      expect(result.status).toBe('success');
      const abs = path.join(dir, 'memory/new.md');
      expect(fs.existsSync(abs)).toBe(true);
      expect(fs.readFileSync(abs, 'utf-8')).toBe('Hello memory');
    });

    it('appends to an existing file', async () => {
      writeFile(dir, 'memory/log.md', 'Entry 1');
      const result = await tools['memory_write']!.handler(
        { path: 'memory/log.md', content: 'Entry 2', mode: 'append' },
        ctx,
      );
      expect(result.status).toBe('success');
      const content = fs.readFileSync(path.join(dir, 'memory/log.md'), 'utf-8');
      expect(content).toContain('Entry 1');
      expect(content).toContain('Entry 2');
    });

    it('overwrites in overwrite mode', async () => {
      writeFile(dir, 'MEMORY.md', 'Old content');
      const result = await tools['memory_write']!.handler(
        { path: 'MEMORY.md', content: 'New content', mode: 'overwrite' },
        ctx,
      );
      expect(result.status).toBe('success');
      const content = fs.readFileSync(path.join(dir, 'MEMORY.md'), 'utf-8');
      expect(content).toBe('New content');
      expect(content).not.toContain('Old content');
    });

    it('creates parent directories automatically', async () => {
      const result = await tools['memory_write']!.handler(
        { path: 'memory/subdir/note.md', content: 'test' },
        ctx,
      );
      expect(result.status).toBe('success');
      expect(fs.existsSync(path.join(dir, 'memory/subdir/note.md'))).toBe(true);
    });

    it('returns written bytes in response', async () => {
      const content = 'Hello world';
      const result = await tools['memory_write']!.handler(
        { path: 'memory/bytes.md', content },
        ctx,
      );
      expect(result.status).toBe('success');
      const data = result.data as { bytes: number; written: boolean; path: string };
      expect(data.written).toBe(true);
      expect(data.bytes).toBe(Buffer.byteLength(content, 'utf-8'));
      expect(data.path).toBe('memory/bytes.md');
    });

    it('returns error for absolute path', async () => {
      const result = await tools['memory_write']!.handler(
        { path: '/tmp/escape.md', content: 'bad' },
        ctx,
      );
      expect(result.status).toBe('error');
    });

    it('legacy path: reindex is disabled (ONNX leak mitigation)', async () => {
      // The legacy createMemoryTools path has in-process ONNX reindex disabled
      // to prevent the 680MB/call memory leak. Re-indexing is handled by the
      // out-of-process memory service (createMemoryToolsWithService).
      const reindexSpy = vi.spyOn(indexer, 'reindex').mockResolvedValue(1);
      await tools['memory_write']!.handler(
        { path: 'memory/note.md', content: 'new content' },
        ctx,
      );
      await new Promise((resolve) => setTimeout(resolve, 10));
      // Legacy path should NOT call reindex (it's commented out)
      expect(reindexSpy).not.toHaveBeenCalled();
      reindexSpy.mockRestore();
    });

    it('adds newline separator when appending to non-empty file', async () => {
      writeFile(dir, 'memory/log.md', 'First entry');
      await tools['memory_write']!.handler(
        { path: 'memory/log.md', content: 'Second entry', mode: 'append' },
        ctx,
      );
      const content = fs.readFileSync(path.join(dir, 'memory/log.md'), 'utf-8');
      expect(content).toBe('First entry\nSecond entry');
    });
  });

  // ─── memory_list ───────────────────────────────────────────────────────────

  describe('memory_list', () => {
    it('returns empty list when no memory files exist', async () => {
      const result = await tools['memory_list']!.handler({}, ctx);
      expect(result.status).toBe('success');
      expect((result.data as { files: unknown[] }).files).toEqual([]);
    });

    it('lists MEMORY.md when it exists', async () => {
      writeFile(dir, 'MEMORY.md', 'Long term memory');
      const result = await tools['memory_list']!.handler({}, ctx);
      expect(result.status).toBe('success');
      const data = result.data as { files: Array<{ path: string }> };
      const paths = data.files.map((f) => f.path);
      expect(paths).toContain('MEMORY.md');
    });

    it('lists files in memory/ directory', async () => {
      writeFile(dir, 'memory/2026-01-01.md', 'Day 1');
      writeFile(dir, 'memory/2026-01-02.md', 'Day 2');
      const result = await tools['memory_list']!.handler({}, ctx);
      const data = result.data as { files: Array<{ path: string }> };
      const paths = data.files.map((f) => f.path);
      expect(paths).toContain('memory/2026-01-01.md');
      expect(paths).toContain('memory/2026-01-02.md');
    });

    it('includes sizeBytes and modified in each entry', async () => {
      writeFile(dir, 'MEMORY.md', 'content');
      const result = await tools['memory_list']!.handler({}, ctx);
      const data = result.data as { files: Array<{ path: string; sizeBytes: number; modified: string }> };
      expect(data.files[0]?.sizeBytes).toBeGreaterThan(0);
      expect(data.files[0]?.modified).toMatch(/^\d{4}-\d{2}-\d{2}T/); // ISO timestamp
    });

    it('lists both MEMORY.md and memory/ files together', async () => {
      writeFile(dir, 'MEMORY.md', 'Long term');
      writeFile(dir, 'memory/2026-02-18.md', 'Daily');
      const result = await tools['memory_list']!.handler({}, ctx);
      const data = result.data as { files: Array<{ path: string }> };
      expect(data.files.length).toBe(2);
    });
  });
});
