/**
 * src/tools/__tests__/files.test.ts
 *
 * Tests for read, write, and edit file tools.
 *
 * Uses a temp directory per test via Node's tmpdir + crypto for isolation.
 * Tests cover:
 * - Write then read round-trip
 * - Write empty file (THE FIX — regression test for OpenClaw bug)
 * - Write creates parent directories
 * - Edit replaces exact text
 * - Edit fails on text not found
 * - Read with offset/limit (line-based slicing)
 * - Read missing file returns error (not throw)
 * - Edit missing file returns error (not throw)
 */

import { describe, it, expect, afterEach } from 'vitest';
import { mkdtempSync, rmSync, existsSync, readFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { readTool, writeTool, editTool } from '../core/files.js';
import { EventBus } from '../../core/index.js';
import type { ToolContext } from '../types.js';

// ─── Test helpers ──────────────────────────────────────────────────────────────

const dirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'uorch-files-test-'));
  dirs.push(dir);
  return dir;
}

function makeContext(workspaceDir: string): ToolContext {
  return {
    sessionKey: 'test',
    workspaceDir,
    bus: new EventBus(),
  };
}

afterEach(() => {
  // Clean up temp dirs
  for (const dir of dirs.splice(0)) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore cleanup errors
    }
  }
});

// ─── write tests ──────────────────────────────────────────────────────────────

describe('write tool', () => {
  it('writes a file and reports bytesWritten', async () => {
    const dir = makeTempDir();
    const result = await writeTool.handler(
      { path: 'hello.txt', content: 'hello world' },
      makeContext(dir),
    );
    expect(result.status).toBe('success');
    const data = result.data as { bytesWritten: number; path: string };
    expect(data.bytesWritten).toBe(Buffer.byteLength('hello world', 'utf8'));
    expect(existsSync(data.path)).toBe(true);
  });

  it('writes an empty file without error (OpenClaw bug regression)', async () => {
    const dir = makeTempDir();
    const result = await writeTool.handler(
      { path: 'empty.txt', content: '' },
      makeContext(dir),
    );
    expect(result.status).toBe('success');
    const data = result.data as { path: string; bytesWritten: number };
    expect(existsSync(data.path)).toBe(true);
    expect(data.bytesWritten).toBe(0);
    expect(readFileSync(data.path, 'utf8')).toBe('');
  });

  it('creates parent directories automatically', async () => {
    const dir = makeTempDir();
    const result = await writeTool.handler(
      { path: 'a/b/c/nested.txt', content: 'deep' },
      makeContext(dir),
    );
    expect(result.status).toBe('success');
    const data = result.data as { path: string };
    expect(existsSync(data.path)).toBe(true);
  });

  it('overwrites existing file content', async () => {
    const dir = makeTempDir();
    await writeTool.handler({ path: 'over.txt', content: 'first' }, makeContext(dir));
    await writeTool.handler({ path: 'over.txt', content: 'second' }, makeContext(dir));

    const readResult = await readTool.handler({ path: 'over.txt' }, makeContext(dir));
    const data = readResult.data as { content: string };
    expect(data.content).toBe('second');
  });
});

// ─── read tests ───────────────────────────────────────────────────────────────

describe('read tool', () => {
  it('reads a file back after writing', async () => {
    const dir = makeTempDir();
    await writeTool.handler({ path: 'read-me.txt', content: 'hello\nworld' }, makeContext(dir));
    const result = await readTool.handler({ path: 'read-me.txt' }, makeContext(dir));

    expect(result.status).toBe('success');
    const data = result.data as { content: string };
    expect(data.content).toBe('hello\nworld');
  });

  it('returns error for missing file (not throw)', async () => {
    const dir = makeTempDir();
    const result = await readTool.handler({ path: 'no-such-file.txt' }, makeContext(dir));
    expect(result.status).toBe('error');
    expect(result.error).toMatch(/not found/i);
  });

  it('applies offset (1-indexed line number)', async () => {
    const dir = makeTempDir();
    const content = 'line1\nline2\nline3\nline4\nline5';
    await writeTool.handler({ path: 'lines.txt', content }, makeContext(dir));

    const result = await readTool.handler(
      { path: 'lines.txt', offset: 3 }, // start at line 3
      makeContext(dir),
    );
    expect(result.status).toBe('success');
    const data = result.data as { content: string };
    const lines = data.content.split('\n');
    expect(lines[0]).toBe('line3');
  });

  it('applies limit (max number of lines)', async () => {
    const dir = makeTempDir();
    const content = Array.from({ length: 100 }, (_, i) => `line${i + 1}`).join('\n');
    await writeTool.handler({ path: 'big.txt', content }, makeContext(dir));

    const result = await readTool.handler(
      { path: 'big.txt', offset: 1, limit: 5 },
      makeContext(dir),
    );
    expect(result.status).toBe('success');
    const data = result.data as { content: string; returnedLines: number };
    expect(data.returnedLines).toBe(5);
    expect(data.content.split('\n')).toHaveLength(5);
  });

  it('reports totalLines in result', async () => {
    const dir = makeTempDir();
    await writeTool.handler({ path: 'count.txt', content: 'a\nb\nc' }, makeContext(dir));
    const result = await readTool.handler({ path: 'count.txt' }, makeContext(dir));
    const data = result.data as { totalLines: number };
    expect(data.totalLines).toBe(3);
  });
});

// ─── edit tests ───────────────────────────────────────────────────────────────

describe('edit tool', () => {
  it('replaces exact text in a file', async () => {
    const dir = makeTempDir();
    await writeTool.handler(
      { path: 'edit-me.txt', content: 'Hello, world! Goodbye, world!' },
      makeContext(dir),
    );

    const result = await editTool.handler(
      { path: 'edit-me.txt', oldText: 'Hello, world!', newText: 'Hi there!' },
      makeContext(dir),
    );
    expect(result.status).toBe('success');

    const readResult = await readTool.handler({ path: 'edit-me.txt' }, makeContext(dir));
    const data = readResult.data as { content: string };
    expect(data.content).toBe('Hi there! Goodbye, world!');
  });

  it('fails when oldText is not found', async () => {
    const dir = makeTempDir();
    await writeTool.handler(
      { path: 'strict.txt', content: 'exact content here' },
      makeContext(dir),
    );

    const result = await editTool.handler(
      { path: 'strict.txt', oldText: 'EXACT CONTENT HERE', newText: 'replaced' },
      makeContext(dir),
    );
    expect(result.status).toBe('error');
    expect(result.error).toMatch(/not found/i);
  });

  it('requires whitespace to match exactly', async () => {
    const dir = makeTempDir();
    await writeTool.handler(
      { path: 'ws.txt', content: 'hello  world' }, // two spaces
      makeContext(dir),
    );

    // Single space — should NOT match
    const result = await editTool.handler(
      { path: 'ws.txt', oldText: 'hello world', newText: 'x' },
      makeContext(dir),
    );
    expect(result.status).toBe('error');
  });

  it('returns error for missing file (not throw)', async () => {
    const dir = makeTempDir();
    const result = await editTool.handler(
      { path: 'ghost.txt', oldText: 'anything', newText: 'replaced' },
      makeContext(dir),
    );
    expect(result.status).toBe('error');
    expect(result.error).toMatch(/not found/i);
  });

  it('replaces first occurrence only', async () => {
    const dir = makeTempDir();
    await writeTool.handler(
      { path: 'dup.txt', content: 'foo foo foo' },
      makeContext(dir),
    );
    await editTool.handler(
      { path: 'dup.txt', oldText: 'foo', newText: 'bar' },
      makeContext(dir),
    );
    const readResult = await readTool.handler({ path: 'dup.txt' }, makeContext(dir));
    const data = readResult.data as { content: string };
    expect(data.content).toBe('bar foo foo');
  });

  it('writes empty newText (replaces with nothing)', async () => {
    const dir = makeTempDir();
    await writeTool.handler(
      { path: 'del.txt', content: 'remove this part and keep rest' },
      makeContext(dir),
    );
    const result = await editTool.handler(
      { path: 'del.txt', oldText: 'remove this part ', newText: '' },
      makeContext(dir),
    );
    expect(result.status).toBe('success');
    const readResult = await readTool.handler({ path: 'del.txt' }, makeContext(dir));
    const data = readResult.data as { content: string };
    expect(data.content).toBe('and keep rest');
  });
});
