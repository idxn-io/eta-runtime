/**
 * src/sessions/__tests__/session-store.test.ts
 *
 * Tests for the JSONL-based SessionStore.
 *
 * Uses a real filesystem (tmp directory per test) to verify that the JSONL
 * format is correct, that append-only behaviour holds, and that list/archive
 * work as expected. No mocks required — the store's only external dependency
 * is Node.js fs.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { SessionStore } from '../session-store.js';
import type { SessionMessage } from '../types.js';

// ─── Helpers ──────────────────────────────────────────────────────────────────

function makeTmpDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'uorch-test-'));
}

function removeTmpDir(dir: string): void {
  fs.rmSync(dir, { recursive: true, force: true });
}

function makeMessage(overrides?: Partial<SessionMessage>): SessionMessage {
  return {
    id: crypto.randomUUID(),
    role: 'user',
    content: 'Hello, world!',
    timestamp: Date.now(),
    tokenEstimate: 4,
    ...overrides,
  };
}

// ─── create ───────────────────────────────────────────────────────────────────

describe('SessionStore — create', () => {
  let tmpDir: string;
  let store: SessionStore;

  beforeEach(() => {
    tmpDir = makeTmpDir();
    store = new SessionStore({ sessionsDir: tmpDir });
  });

  afterEach(() => removeTmpDir(tmpDir));

  it('creates a session and persists meta + empty JSONL file', () => {
    const session = store.create('test:session:1', 'agent-a');

    expect(session.key).toBe('test:session:1');
    expect(session.agentId).toBe('agent-a');
    expect(session.messages).toHaveLength(0);
    expect(session.metadata.totalTokens).toBe(0);
    expect(session.metadata.messageCount).toBe(0);

    // Meta file should exist
    const metaFile = path.join(tmpDir, 'test_session_1.meta.json');
    expect(fs.existsSync(metaFile)).toBe(true);

    // JSONL file should exist (empty)
    const jsonlFile = path.join(tmpDir, 'test_session_1.jsonl');
    expect(fs.existsSync(jsonlFile)).toBe(true);
    expect(fs.readFileSync(jsonlFile, 'utf-8')).toBe('');
  });

  it('throws if session key already exists', () => {
    store.create('dup:key', 'agent-a');
    expect(() => store.create('dup:key', 'agent-b')).toThrow(/already exists/);
  });
});

// ─── load ─────────────────────────────────────────────────────────────────────

describe('SessionStore — load', () => {
  let tmpDir: string;
  let store: SessionStore;

  beforeEach(() => {
    tmpDir = makeTmpDir();
    store = new SessionStore({ sessionsDir: tmpDir });
  });

  afterEach(() => removeTmpDir(tmpDir));

  it('returns null for a non-existent session', () => {
    expect(store.load('does:not:exist')).toBeNull();
  });

  it('loads a created session with correct fields', () => {
    store.create('load:me', 'agent-a');
    const loaded = store.load('load:me');

    expect(loaded).not.toBeNull();
    expect(loaded!.key).toBe('load:me');
    expect(loaded!.agentId).toBe('agent-a');
    expect(loaded!.messages).toHaveLength(0);
  });

  it('loads messages that were previously appended', () => {
    store.create('with:messages', 'agent-a');

    const msg1 = makeMessage({ content: 'First message' });
    const msg2 = makeMessage({ role: 'assistant', content: 'Second message' });
    store.append('with:messages', msg1);
    store.append('with:messages', msg2);

    const loaded = store.load('with:messages');
    expect(loaded!.messages).toHaveLength(2);
    expect(loaded!.messages[0].content).toBe('First message');
    expect(loaded!.messages[1].content).toBe('Second message');
  });
});

// ─── append ───────────────────────────────────────────────────────────────────

describe('SessionStore — append', () => {
  let tmpDir: string;
  let store: SessionStore;

  beforeEach(() => {
    tmpDir = makeTmpDir();
    store = new SessionStore({ sessionsDir: tmpDir });
  });

  afterEach(() => removeTmpDir(tmpDir));

  it('appends one JSON line per message to the JSONL file', () => {
    store.create('append:test', 'agent-a');

    const msg1 = makeMessage({ content: 'Alpha' });
    const msg2 = makeMessage({ content: 'Beta' });
    store.append('append:test', msg1);
    store.append('append:test', msg2);

    const jsonlFile = path.join(tmpDir, 'append_test.jsonl');
    const raw = fs.readFileSync(jsonlFile, 'utf-8');
    const lines = raw.split('\n').filter(l => l.trim().length > 0);

    expect(lines).toHaveLength(2);
    expect(JSON.parse(lines[0])).toMatchObject({ content: 'Alpha' });
    expect(JSON.parse(lines[1])).toMatchObject({ content: 'Beta' });
  });

  it('throws when appending to a non-existent session', () => {
    expect(() => store.append('no:session', makeMessage())).toThrow(/does not exist/);
  });

  it('each append call adds exactly one line (no rewrites)', () => {
    store.create('line:count', 'agent-a');

    for (let i = 0; i < 5; i++) {
      store.append('line:count', makeMessage({ content: `Message ${i}` }));
    }

    const jsonlFile = path.join(tmpDir, 'line_count.jsonl');
    const raw = fs.readFileSync(jsonlFile, 'utf-8');
    const lines = raw.split('\n').filter(l => l.trim().length > 0);
    expect(lines).toHaveLength(5);
  });
});

// ─── save (full rewrite) ──────────────────────────────────────────────────────

describe('SessionStore — save', () => {
  let tmpDir: string;
  let store: SessionStore;

  beforeEach(() => {
    tmpDir = makeTmpDir();
    store = new SessionStore({ sessionsDir: tmpDir });
  });

  afterEach(() => removeTmpDir(tmpDir));

  it('rewrites the JSONL file with new message list', () => {
    const session = store.create('rewrite:test', 'agent-a');

    // Append some messages first
    const old = makeMessage({ content: 'Old message' });
    store.append('rewrite:test', old);

    // Now save with a completely different message list
    const kept = makeMessage({ content: 'Kept after compaction' });
    session.messages = [kept];
    session.metadata.messageCount = 1;
    store.save('rewrite:test', session);

    const loaded = store.load('rewrite:test');
    expect(loaded!.messages).toHaveLength(1);
    expect(loaded!.messages[0].content).toBe('Kept after compaction');
  });

  it('save round-trip preserves all message fields', () => {
    const session = store.create('roundtrip:save', 'agent-b');
    const msg = makeMessage({
      role: 'assistant',
      content: 'Round-trip check',
      tokenEstimate: 42,
    });
    session.messages = [msg];
    store.save('roundtrip:save', session);

    const loaded = store.load('roundtrip:save');
    expect(loaded!.messages[0]).toMatchObject({
      role: 'assistant',
      content: 'Round-trip check',
      tokenEstimate: 42,
    });
  });
});

// ─── list ─────────────────────────────────────────────────────────────────────

describe('SessionStore — list', () => {
  let tmpDir: string;
  let store: SessionStore;

  beforeEach(() => {
    tmpDir = makeTmpDir();
    store = new SessionStore({ sessionsDir: tmpDir });
  });

  afterEach(() => removeTmpDir(tmpDir));

  it('returns all sessions when no filter is applied', () => {
    store.create('session:one', 'agent-a');
    store.create('session:two', 'agent-b');

    const all = store.list();
    const keys = all.map(s => s.key).sort();
    expect(keys).toEqual(['session:one', 'session:two'].sort());
  });

  it('filters by agentId', () => {
    store.create('list:a1', 'alpha');
    store.create('list:a2', 'alpha');
    store.create('list:b1', 'beta');

    const alphas = store.list({ agentId: 'alpha' });
    expect(alphas).toHaveLength(2);
    expect(alphas.every(s => s.agentId === 'alpha')).toBe(true);
  });

  it('filters by activeAfter', () => {
    const before = Date.now() - 10000;
    store.create('old:session', 'agent-a');

    // Manually update meta to have an old lastActiveAt — simulate via save()
    const session = store.load('old:session')!;
    session.lastActiveAt = before;
    store.save('old:session', session);

    store.create('new:session', 'agent-a');

    const recent = store.list({ activeAfter: Date.now() - 5000 });
    const keys = recent.map(s => s.key);
    expect(keys).not.toContain('old:session');
    expect(keys).toContain('new:session');
  });

  it('does not include message arrays in summary results', () => {
    store.create('summary:check', 'agent-a');
    const summaries = store.list();
    // SessionSummary has no messages field
    for (const s of summaries) {
      expect(s).not.toHaveProperty('messages');
    }
  });
});

// ─── archive ──────────────────────────────────────────────────────────────────

describe('SessionStore — archive', () => {
  let tmpDir: string;
  let store: SessionStore;

  beforeEach(() => {
    tmpDir = makeTmpDir();
    store = new SessionStore({ sessionsDir: tmpDir });
  });

  afterEach(() => removeTmpDir(tmpDir));

  it('moves session files to the archive subdirectory', () => {
    store.create('archive:me', 'agent-a');
    store.append('archive:me', makeMessage());

    store.archive('archive:me');

    // Original files should be gone
    expect(fs.existsSync(path.join(tmpDir, 'archive_me.meta.json'))).toBe(false);
    expect(fs.existsSync(path.join(tmpDir, 'archive_me.jsonl'))).toBe(false);

    // Archive files should exist
    expect(fs.existsSync(path.join(tmpDir, 'archive', 'archive_me.meta.json'))).toBe(true);
    expect(fs.existsSync(path.join(tmpDir, 'archive', 'archive_me.jsonl'))).toBe(true);
  });

  it('throws when archiving a non-existent session', () => {
    expect(() => store.archive('ghost:session')).toThrow(/not found/);
  });

  it('archived session no longer appears in list()', () => {
    store.create('hide:me', 'agent-a');
    store.archive('hide:me');

    const listed = store.list();
    expect(listed.map(s => s.key)).not.toContain('hide:me');
  });
});

// ─── delete ───────────────────────────────────────────────────────────────────

describe('SessionStore — delete', () => {
  let tmpDir: string;
  let store: SessionStore;

  beforeEach(() => {
    tmpDir = makeTmpDir();
    store = new SessionStore({ sessionsDir: tmpDir });
  });

  afterEach(() => removeTmpDir(tmpDir));

  it('removes both files and load returns null', () => {
    store.create('del:me', 'agent-a');
    store.delete('del:me');

    expect(store.load('del:me')).toBeNull();
    expect(fs.existsSync(path.join(tmpDir, 'del_me.jsonl'))).toBe(false);
    expect(fs.existsSync(path.join(tmpDir, 'del_me.meta.json'))).toBe(false);
  });

  it('delete is idempotent — does not throw for missing session', () => {
    expect(() => store.delete('no:such:session')).not.toThrow();
  });
});

// ─── JSONL resilience (dirty shutdown recovery) ──────────────────────────────

describe('SessionStore — JSONL resilience', () => {
  let tmpDir: string;
  let store: SessionStore;

  beforeEach(() => {
    tmpDir = makeTmpDir();
    store = new SessionStore({ sessionsDir: tmpDir });
  });

  afterEach(() => removeTmpDir(tmpDir));

  it('survives null byte padding at end of JSONL (dirty shutdown)', () => {
    const session = store.create('corrupt:nullpad', 'agent-a');
    const msg = makeMessage({ content: 'before the crash' });
    store.append('corrupt:nullpad', msg);

    // Simulate dirty shutdown: append null bytes to the JSONL file
    const jsonlPath = path.join(tmpDir, 'corrupt_nullpad.jsonl');
    const nullPad = Buffer.alloc(2048, 0x00);
    fs.appendFileSync(jsonlPath, nullPad);

    const loaded = store.load('corrupt:nullpad');
    expect(loaded).not.toBeNull();
    expect(loaded!.messages).toHaveLength(1);
    expect(loaded!.messages[0].content).toBe('before the crash');
  });

  it('survives null bytes interleaved with valid lines', () => {
    const session = store.create('corrupt:mixed', 'agent-a');
    const msg1 = makeMessage({ content: 'message one' });
    const msg2 = makeMessage({ content: 'message two' });
    store.append('corrupt:mixed', msg1);

    // Inject a line of null bytes between valid messages
    const jsonlPath = path.join(tmpDir, 'corrupt_mixed.jsonl');
    const nullLine = Buffer.alloc(512, 0x00);
    fs.appendFileSync(jsonlPath, nullLine);
    fs.appendFileSync(jsonlPath, '\n');
    fs.appendFileSync(jsonlPath, JSON.stringify(msg2) + '\n', 'utf-8');

    const loaded = store.load('corrupt:mixed');
    expect(loaded).not.toBeNull();
    expect(loaded!.messages).toHaveLength(2);
    expect(loaded!.messages[0].content).toBe('message one');
    expect(loaded!.messages[1].content).toBe('message two');
  });

  it('survives truncated JSON line (mid-write crash)', () => {
    const session = store.create('corrupt:truncated', 'agent-a');
    const msg = makeMessage({ content: 'valid message' });
    store.append('corrupt:truncated', msg);

    // Simulate mid-write: append a partial JSON line
    const jsonlPath = path.join(tmpDir, 'corrupt_truncated.jsonl');
    fs.appendFileSync(jsonlPath, '{"role":"assistant","content":"cut off mid-\n', 'utf-8');

    const loaded = store.load('corrupt:truncated');
    expect(loaded).not.toBeNull();
    expect(loaded!.messages).toHaveLength(1);
    expect(loaded!.messages[0].content).toBe('valid message');
  });

  it('returns empty messages array for fully corrupted JSONL', () => {
    store.create('corrupt:total', 'agent-a');

    // Overwrite the JSONL with pure garbage
    const jsonlPath = path.join(tmpDir, 'corrupt_total.jsonl');
    fs.writeFileSync(jsonlPath, 'not json at all\n{broken\n\x00\x00\x00\n', 'utf-8');

    const loaded = store.load('corrupt:total');
    expect(loaded).not.toBeNull();
    expect(loaded!.messages).toHaveLength(0);
  });

  it('searchCanonical handles null bytes in canonical log', () => {
    store.create('corrupt:search', 'agent-a');
    const msg = makeMessage({ content: 'findable content here' });
    store.append('corrupt:search', msg);

    // Append null bytes to canonical log
    const canonicalPath = path.join(tmpDir, 'corrupt_search.canonical.jsonl');
    const nullPad = Buffer.alloc(1024, 0x00);
    fs.appendFileSync(canonicalPath, nullPad);

    const results = store.searchCanonical('corrupt:search', 'findable');
    expect(results).toHaveLength(1);
    expect(results[0].content).toBe('findable content here');
  });
});
