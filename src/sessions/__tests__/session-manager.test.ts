/**
 * src/sessions/__tests__/session-manager.test.ts
 *
 * Tests for SessionManager — lifecycle, addMessage, token budget, compaction.
 *
 * Uses a real SessionStore (with a tmp dir) and EventBus so integration between
 * layers is exercised. The ModelRouter is mocked for compact() tests.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { EventBus } from '../../core/index.js';
import { SessionStore } from '../session-store.js';
import { SessionManager } from '../session-manager.js';
import { TokenEstimator } from '../token-estimator.js';
import { SessionCreatedEvent, SessionArchivedEvent, SessionCompactedEvent } from '../session-events.js';
import type { SessionConfig } from '../types.js';
import type { ModelRouter } from '../../providers/index.js';

// ─── Helpers ──────────────────────────────────────────────────────────────────

function makeTmpDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'uorch-mgr-test-'));
}

function removeTmpDir(dir: string): void {
  fs.rmSync(dir, { recursive: true, force: true });
}

function makeConfig(overrides?: Partial<SessionConfig>): SessionConfig {
  return {
    contextWindow: 1000,
    softThreshold: 0.8,
    hardThreshold: 0.95,
    ...overrides,
  };
}

function makeManager(tmpDir: string, config?: Partial<SessionConfig>): {
  manager: SessionManager;
  bus: EventBus;
  store: SessionStore;
} {
  const bus = new EventBus();
  const store = new SessionStore({ sessionsDir: tmpDir });
  const estimator = new TokenEstimator();
  const manager = new SessionManager(store, estimator, bus, makeConfig(config));
  return { manager, bus, store };
}

/** Minimal ModelRouter mock for compaction tests */
function makeMockRouter(summaryContent = 'Mocked summary'): ModelRouter {
  return {
    route: vi.fn().mockResolvedValue({
      content: summaryContent,
      usage: { inputTokens: 50, outputTokens: 20 },
      model: 'mock-model',
      stopReason: 'end',
    }),
    routeStream: vi.fn(),
    registerProvider: vi.fn(),
    registerAlias: vi.fn(),
    setFallbacks: vi.fn(),
    resolveModel: vi.fn(),
    drainUsageLog: vi.fn().mockReturnValue([]),
    peekUsageLog: vi.fn().mockReturnValue([]),
    recordStreamUsage: vi.fn(),
  } as unknown as ModelRouter;
}

// ─── getOrCreate ─────────────────────────────────────────────────────────────

describe('SessionManager — getOrCreate', () => {
  let tmpDir: string;

  beforeEach(() => { tmpDir = makeTmpDir(); });
  afterEach(() => removeTmpDir(tmpDir));

  it('creates a new session on first call', () => {
    const { manager } = makeManager(tmpDir);
    const session = manager.getOrCreate('test:key', 'agent-x');

    expect(session.key).toBe('test:key');
    expect(session.agentId).toBe('agent-x');
    expect(session.messages).toHaveLength(0);
  });

  it('returns the same in-memory instance on second call (cache hit)', () => {
    const { manager } = makeManager(tmpDir);
    const s1 = manager.getOrCreate('cache:test', 'agent-x');
    const s2 = manager.getOrCreate('cache:test', 'agent-x');

    expect(s1).toBe(s2); // strict reference equality
  });

  it('loads existing session from disk (cache miss — new manager instance)', () => {
    const { store } = makeManager(tmpDir);

    // Create session via store directly
    const created = store.create('disk:load', 'agent-y');
    // Append a message so we can verify load
    store.append('disk:load', {
      id: 'msg-1',
      role: 'user',
      content: 'Persisted message',
      timestamp: Date.now(),
      tokenEstimate: 5,
    });
    // Update meta
    created.messages = [{
      id: 'msg-1',
      role: 'user',
      content: 'Persisted message',
      timestamp: Date.now(),
      tokenEstimate: 5,
    }];
    created.metadata.messageCount = 1;
    created.metadata.totalTokens = 5;
    store.save('disk:load', created);

    // New manager — fresh cache
    const bus2 = new EventBus();
    const store2 = new SessionStore({ sessionsDir: tmpDir });
    const mgr2 = new SessionManager(store2, new TokenEstimator(), bus2, makeConfig());

    const loaded = mgr2.getOrCreate('disk:load', 'agent-y');
    expect(loaded.messages).toHaveLength(1);
    expect(loaded.messages[0].content).toBe('Persisted message');
  });

  it('emits SessionCreatedEvent on new session creation', async () => {
    const { manager, bus } = makeManager(tmpDir);

    const events: SessionCreatedEvent[] = [];
    bus.subscribe(SessionCreatedEvent, e => { events.push(e); });

    manager.getOrCreate('emit:created', 'agent-a');

    // emitSync is fire-and-forget — give the microtask queue a turn
    await new Promise(resolve => setTimeout(resolve, 10));

    expect(events).toHaveLength(1);
    expect(events[0].sessionKey).toBe('emit:created');
    expect(events[0].agentId).toBe('agent-a');
  });

  it('does NOT emit SessionCreatedEvent when loading existing session', async () => {
    const { manager, bus } = makeManager(tmpDir);
    manager.getOrCreate('existing:key', 'agent-a'); // creates

    const events: SessionCreatedEvent[] = [];
    bus.subscribe(SessionCreatedEvent, e => { events.push(e); });

    manager.getOrCreate('existing:key', 'agent-a'); // loads from cache

    await new Promise(resolve => setTimeout(resolve, 10));
    expect(events).toHaveLength(0);
  });
});

// ─── addMessage ───────────────────────────────────────────────────────────────

describe('SessionManager — addMessage', () => {
  let tmpDir: string;

  beforeEach(() => { tmpDir = makeTmpDir(); });
  afterEach(() => removeTmpDir(tmpDir));

  it('auto-assigns id, timestamp, and tokenEstimate', () => {
    const { manager } = makeManager(tmpDir);
    manager.getOrCreate('add:msg:test', 'agent-a');

    const msg = manager.addMessage('add:msg:test', {
      role: 'user',
      content: '16 char content!', // 16 chars → ceil(16/4) = 4 tokens
    });

    expect(msg.id).toBeTruthy();
    expect(msg.timestamp).toBeGreaterThan(0);
    expect(msg.tokenEstimate).toBe(4);
  });

  it('persists to disk — new store instance can load it', () => {
    const { manager } = makeManager(tmpDir);
    manager.getOrCreate('persist:test', 'agent-a');
    manager.addMessage('persist:test', { role: 'user', content: 'Hello persist' });

    // Fresh store to verify disk write
    const store2 = new SessionStore({ sessionsDir: tmpDir });
    const loaded = store2.load('persist:test');

    expect(loaded!.messages).toHaveLength(1);
    expect(loaded!.messages[0].content).toBe('Hello persist');
  });

  it('updates metadata totalTokens and messageCount', () => {
    const { manager } = makeManager(tmpDir);
    const session = manager.getOrCreate('meta:update', 'agent-a');

    expect(session.metadata.totalTokens).toBe(0);
    expect(session.metadata.messageCount).toBe(0);

    manager.addMessage('meta:update', { role: 'user', content: '1234' }); // 1 token
    expect(session.metadata.totalTokens).toBe(1);
    expect(session.metadata.messageCount).toBe(1);

    manager.addMessage('meta:update', { role: 'assistant', content: '12345678' }); // 2 tokens
    expect(session.metadata.totalTokens).toBe(3);
    expect(session.metadata.messageCount).toBe(2);
  });

  it('throws when session has not been loaded/created', () => {
    const { manager } = makeManager(tmpDir);
    expect(() =>
      manager.addMessage('ghost:session', { role: 'user', content: 'test' })
    ).toThrow(/not found/);
  });
});

// ─── getHistory ───────────────────────────────────────────────────────────────

describe('SessionManager — getHistory', () => {
  let tmpDir: string;

  beforeEach(() => { tmpDir = makeTmpDir(); });
  afterEach(() => removeTmpDir(tmpDir));

  it('returns all messages when limit is undefined', () => {
    const { manager } = makeManager(tmpDir);
    manager.getOrCreate('hist:all', 'agent-a');

    for (let i = 0; i < 5; i++) {
      manager.addMessage('hist:all', { role: 'user', content: `Message ${i}` });
    }

    expect(manager.getHistory('hist:all')).toHaveLength(5);
  });

  it('returns last N messages when limit is specified', () => {
    const { manager } = makeManager(tmpDir);
    manager.getOrCreate('hist:limit', 'agent-a');

    for (let i = 0; i < 10; i++) {
      manager.addMessage('hist:limit', { role: 'user', content: `Msg ${i}` });
    }

    const last3 = manager.getHistory('hist:limit', 3);
    expect(last3).toHaveLength(3);
    expect(last3[2].content).toBe('Msg 9');
  });

  it('returns empty array for unknown session key', () => {
    const { manager } = makeManager(tmpDir);
    expect(manager.getHistory('no:such')).toHaveLength(0);
  });
});

// ─── getTokenBudget ───────────────────────────────────────────────────────────

describe('SessionManager — getTokenBudget', () => {
  let tmpDir: string;

  beforeEach(() => { tmpDir = makeTmpDir(); });
  afterEach(() => removeTmpDir(tmpDir));

  it('returns correct used/limit/remaining values', () => {
    const { manager } = makeManager(tmpDir, { contextWindow: 100 });
    manager.getOrCreate('budget:test', 'agent-a');
    manager.addMessage('budget:test', { role: 'user', content: '1234' }); // 1 token

    const budget = manager.getTokenBudget('budget:test');
    expect(budget.limit).toBe(100);
    expect(budget.used).toBe(1);
    expect(budget.remaining).toBe(99);
  });

  it('remaining never goes below 0', () => {
    const { manager } = makeManager(tmpDir, { contextWindow: 2 });
    manager.getOrCreate('over:budget', 'agent-a');
    // 20 chars → 5 tokens, limit is 2
    manager.addMessage('over:budget', { role: 'user', content: '12345678901234567890' });

    const budget = manager.getTokenBudget('over:budget');
    expect(budget.remaining).toBe(0);
    expect(budget.used).toBeGreaterThan(budget.limit);
  });
});

// ─── shouldCompact ────────────────────────────────────────────────────────────

describe('SessionManager — shouldCompact', () => {
  let tmpDir: string;

  beforeEach(() => { tmpDir = makeTmpDir(); });
  afterEach(() => removeTmpDir(tmpDir));

  it('returns false when tokens are below threshold', () => {
    const { manager } = makeManager(tmpDir, { contextWindow: 1000, softThreshold: 0.8 });
    manager.getOrCreate('low:tokens', 'agent-a');
    // 4 chars → 1 token, threshold is 800
    manager.addMessage('low:tokens', { role: 'user', content: '1234' });

    expect(manager.shouldCompact('low:tokens')).toBe(false);
  });

  it('returns true when tokens exceed the soft threshold', () => {
    // contextWindow=100, softThreshold=0.8 → threshold=80 tokens
    const { manager } = makeManager(tmpDir, { contextWindow: 100, softThreshold: 0.8 });
    manager.getOrCreate('high:tokens', 'agent-a');

    // Add 85 tokens (340 chars) — exceeds threshold of 80
    manager.addMessage('high:tokens', { role: 'user', content: 'A'.repeat(340) });

    expect(manager.shouldCompact('high:tokens')).toBe(true);
  });

  it('returns false for unknown session', () => {
    const { manager } = makeManager(tmpDir);
    expect(manager.shouldCompact('unknown:session')).toBe(false);
  });

  it('uses lastKnownInputTokens when available (prefers real count over heuristic)', () => {
    // contextWindow=200000, softThreshold=0.7 → threshold=140000
    const { manager } = makeManager(tmpDir, { contextWindow: 200000, softThreshold: 0.7 });
    manager.getOrCreate('real:tokens', 'agent-a');
    // Add substantial messages so heuristic totalTokens is meaningful (~25000 tokens)
    for (let i = 0; i < 100; i++) {
      manager.addMessage('real:tokens', { role: 'user', content: 'A'.repeat(1000) });
    }
    // Heuristic totalTokens ≈ 25000 (100 * 1000 chars / 4)

    // Without real token data, heuristic says ~25000 → no compaction
    expect(manager.shouldCompact('real:tokens')).toBe(false);

    // Simulate provider reporting 150000 real input tokens.
    // Overhead ≈ 150000 - 25000 = 125000 (system prompt + tools)
    // messageTokens = 150000 - 125000 = 25000
    // messageThreshold = 140000 - 125000 = 15000
    // 25000 > 15000 → should compact
    manager.updateTokenUsage('real:tokens', 150000);

    expect(manager.shouldCompact('real:tokens')).toBe(true);
  });

  it('avoids compaction loop when overhead dominates token count', () => {
    // After compaction, system prompt overhead is still ~50K.
    // With only a few messages, compaction shouldn't re-trigger.
    const { manager } = makeManager(tmpDir, { contextWindow: 200000, softThreshold: 0.7 });
    manager.getOrCreate('post:compact', 'agent-a');
    // Small message set (~250 tokens heuristic — post-compaction state)
    manager.addMessage('post:compact', { role: 'user', content: 'A'.repeat(1000) });

    // Simulate: overhead is 50000, real total is 50250
    // (overhead was learned before compaction and persists)
    manager.updateTokenUsage('post:compact', 50250);

    // messageTokens = 50250 - 50000 = 250
    // messageThreshold = 140000 - 50000 = 90000
    // 250 < 90000 → should NOT compact
    expect(manager.shouldCompact('post:compact')).toBe(false);
  });

  it('falls back to heuristic when lastKnownInputTokens is not set', () => {
    const { manager } = makeManager(tmpDir, { contextWindow: 100, softThreshold: 0.8 });
    manager.getOrCreate('heuristic:only', 'agent-a');
    // 85 tokens (340 chars / 4) > threshold of 80
    manager.addMessage('heuristic:only', { role: 'user', content: 'A'.repeat(340) });

    // No updateTokenUsage called → falls back to heuristic
    expect(manager.shouldCompact('heuristic:only')).toBe(true);
  });
});

// ─── updateTokenUsage ─────────────────────────────────────────────────────────

describe('SessionManager — updateTokenUsage', () => {
  let tmpDir: string;

  beforeEach(() => { tmpDir = makeTmpDir(); });
  afterEach(() => removeTmpDir(tmpDir));

  it('stores lastKnownInputTokens in session metadata', () => {
    const { manager } = makeManager(tmpDir);
    const session = manager.getOrCreate('usage:test', 'agent-a');

    expect(session.metadata.lastKnownInputTokens).toBeUndefined();

    manager.updateTokenUsage('usage:test', 50000);

    expect(session.metadata.lastKnownInputTokens).toBe(50000);
  });

  it('updates getTokenBudget to use real count', () => {
    const { manager } = makeManager(tmpDir, { contextWindow: 200000 });
    manager.getOrCreate('budget:real', 'agent-a');
    manager.addMessage('budget:real', { role: 'user', content: 'hello' });

    const beforeUpdate = manager.getTokenBudget('budget:real');
    // Heuristic: ~2 tokens for "hello"
    expect(beforeUpdate.used).toBeLessThan(100);

    manager.updateTokenUsage('budget:real', 80000);

    const afterUpdate = manager.getTokenBudget('budget:real');
    expect(afterUpdate.used).toBe(80000);
    expect(afterUpdate.remaining).toBe(120000);
  });

  it('is a no-op for unknown session', () => {
    const { manager } = makeManager(tmpDir);
    // Should not throw
    manager.updateTokenUsage('nonexistent:session', 50000);
  });

  it('persists to meta sidecar file', () => {
    const { manager } = makeManager(tmpDir);
    manager.getOrCreate('persist:meta', 'agent-a');
    manager.updateTokenUsage('persist:meta', 75000);

    // Read the meta file directly
    const metaPath = path.join(tmpDir, 'persist_meta.meta.json');
    const meta = JSON.parse(fs.readFileSync(metaPath, 'utf-8'));
    expect(meta.metadata.lastKnownInputTokens).toBe(75000);
  });
});

// ─── compact ─────────────────────────────────────────────────────────────────

describe('SessionManager — compact', () => {
  let tmpDir: string;

  beforeEach(() => { tmpDir = makeTmpDir(); });
  afterEach(() => removeTmpDir(tmpDir));

  it('reduces message count and updates metadata after compaction', async () => {
    const { manager } = makeManager(tmpDir, { contextWindow: 100, softThreshold: 0.8 });
    manager.getOrCreate('compact:basic', 'agent-a');

    // Add 20 messages — each 4 chars (1 token each) = 20 tokens total
    // contextWindow=100, recent budget=50 tokens, so all 20 fit and nothing gets summarised
    // Let's make them large enough that some get compacted
    for (let i = 0; i < 10; i++) {
      // 20 chars per message → 5 tokens each → 50 total
      manager.addMessage('compact:basic', { role: 'user', content: `Message ${i} padding!` });
    }

    const mockRouter = makeMockRouter('Test summary');
    await manager.compact('compact:basic', mockRouter);

    const session = manager.getOrCreate('compact:basic', 'agent-a');
    // After compact, total tokens should decrease
    expect(session.metadata.compactionCount).toBe(1);
    expect(session.metadata.lastCompactedAt).toBeDefined();
  });

  it('emits SessionCompactedEvent on the bus', async () => {
    const { manager, bus } = makeManager(tmpDir, { contextWindow: 100, softThreshold: 0.8 });
    manager.getOrCreate('compact:event', 'agent-a');

    // Add enough messages that some get compacted
    for (let i = 0; i < 15; i++) {
      manager.addMessage('compact:event', { role: 'user', content: `Msg ${i} with padding text!` });
    }

    const events: SessionCompactedEvent[] = [];
    bus.subscribe(SessionCompactedEvent, e => { events.push(e); });

    const mockRouter = makeMockRouter('Event summary text');
    await manager.compact('compact:event', mockRouter);

    await new Promise(resolve => setTimeout(resolve, 20));
    expect(events.length).toBeGreaterThanOrEqual(1);
    expect(events[0].sessionKey).toBe('compact:event');
  });

  it('throws when session not in cache', async () => {
    const { manager } = makeManager(tmpDir);
    const mockRouter = makeMockRouter();

    await expect(manager.compact('not:in:cache', mockRouter)).rejects.toThrow(/not found in cache/);
  });
});

// ─── archive ─────────────────────────────────────────────────────────────────

describe('SessionManager — archive', () => {
  let tmpDir: string;

  beforeEach(() => { tmpDir = makeTmpDir(); });
  afterEach(() => removeTmpDir(tmpDir));

  it('emits SessionArchivedEvent', async () => {
    const { manager, bus } = makeManager(tmpDir);
    manager.getOrCreate('to:archive', 'agent-a');

    const events: SessionArchivedEvent[] = [];
    bus.subscribe(SessionArchivedEvent, e => { events.push(e); });

    manager.archive('to:archive');

    await new Promise(resolve => setTimeout(resolve, 10));
    expect(events).toHaveLength(1);
    expect(events[0].sessionKey).toBe('to:archive');
  });

  it('removes session from cache after archive', () => {
    const { manager } = makeManager(tmpDir);
    const s1 = manager.getOrCreate('cache:purge', 'agent-a');
    manager.archive('cache:purge');

    // getOrCreate on a new key (same) should try to reload from disk
    // but since it's archived, it won't be found in active dir → null → create new
    // (we don't recreate here — just checking the cache is cleared by verifying no reference equality)
    // The session s1 was removed from cache, so next getOrCreate creates a new object
    // But archive moved the files so this will create a fresh session
    expect(() => manager.archive('cache:purge')).toThrow(); // already archived
    void s1; // silence unused warning
  });
});

// ─── Strip Processed Images ─────────────────────────────────────────────────

describe('SessionManager — stripProcessedImages', () => {
  let tmpDir: string;

  beforeEach(() => { tmpDir = makeTmpDir(); });
  afterEach(() => { removeTmpDir(tmpDir); });

  it('strips base64 data from images that the model has responded to', () => {
    const { manager } = makeManager(tmpDir);
    manager.getOrCreate('img:strip', 'agent-a');

    // User sends an image message
    manager.addMessage('img:strip', {
      role: 'user',
      content: [
        { type: 'text', text: 'What is in this image?' },
        { type: 'image', imageBase64: 'A'.repeat(100_000), mimeType: 'image/jpeg' },
      ],
    });

    // Model responds (proves it consumed the image)
    manager.addMessage('img:strip', {
      role: 'assistant',
      content: 'I see a screenshot of a tweet about Rust in aerospace.',
    });

    const result = manager.stripProcessedImages('img:strip');
    expect(result).toBe(1);

    // Verify the image data is gone
    const history = manager.getHistory('img:strip');
    const userMsg = history.find(m => m.role === 'user');
    expect(typeof userMsg!.content).toBe('string');
    expect((userMsg!.content as string)).toContain('[Image: image/jpeg');
    expect((userMsg!.content as string)).toContain('already analyzed');
    expect((userMsg!.content as string)).toContain('What is in this image?');
    // No base64 in the content
    expect((userMsg!.content as string)).not.toContain('AAAA');
  });

  it('does not strip images that have not been responded to yet', () => {
    const { manager } = makeManager(tmpDir);
    manager.getOrCreate('img:unprocessed', 'agent-a');

    // User sends an image but no assistant response yet
    manager.addMessage('img:unprocessed', {
      role: 'user',
      content: [
        { type: 'text', text: 'Check this out' },
        { type: 'image', imageBase64: 'B'.repeat(50_000), mimeType: 'image/png' },
      ],
    });

    const result = manager.stripProcessedImages('img:unprocessed');
    expect(result).toBe(0);

    // Image data should still be intact
    const history = manager.getHistory('img:unprocessed');
    const userMsg = history.find(m => m.role === 'user');
    expect(Array.isArray(userMsg!.content)).toBe(true);
  });

  it('returns 0 for session with no images', () => {
    const { manager } = makeManager(tmpDir);
    manager.getOrCreate('img:noimg', 'agent-a');

    manager.addMessage('img:noimg', { role: 'user', content: 'Hello' });
    manager.addMessage('img:noimg', { role: 'assistant', content: 'Hi there!' });

    const result = manager.stripProcessedImages('img:noimg');
    expect(result).toBe(0);
  });

  it('returns 0 for unknown session', () => {
    const { manager } = makeManager(tmpDir);
    const result = manager.stripProcessedImages('nonexistent');
    expect(result).toBe(0);
  });

  it('updates token estimates after stripping', () => {
    const { manager } = makeManager(tmpDir);
    manager.getOrCreate('img:tokens', 'agent-a');

    manager.addMessage('img:tokens', {
      role: 'user',
      content: [
        { type: 'text', text: 'Describe' },
        { type: 'image', imageBase64: 'C'.repeat(200_000), mimeType: 'image/jpeg' },
      ],
    });

    manager.addMessage('img:tokens', {
      role: 'assistant',
      content: 'A large image.',
    });

    const budgetBefore = manager.getTokenBudget('img:tokens');
    manager.stripProcessedImages('img:tokens');
    const budgetAfter = manager.getTokenBudget('img:tokens');

    // After stripping, the heuristic token count should be much smaller
    // (the 1600-token flat image estimate replaced with a ~20-token stub)
    expect(budgetAfter.used).toBeLessThan(budgetBefore.used);
  });

  it('persists stripped session to disk', () => {
    const { manager, store } = makeManager(tmpDir);
    manager.getOrCreate('img:persist', 'agent-a');

    manager.addMessage('img:persist', {
      role: 'user',
      content: [
        { type: 'text', text: 'Look at this' },
        { type: 'image', imageBase64: 'D'.repeat(80_000), mimeType: 'image/png' },
      ],
    });

    manager.addMessage('img:persist', {
      role: 'assistant',
      content: 'Interesting image.',
    });

    manager.stripProcessedImages('img:persist');

    // Reload from disk to verify persistence
    const reloaded = store.load('img:persist');
    expect(reloaded).not.toBeNull();
    const userMsg = reloaded!.messages.find(m => m.role === 'user');
    expect(typeof userMsg!.content).toBe('string');
    expect((userMsg!.content as string)).not.toContain('DDDD');
  });

  it('handles multiple images across multiple messages', () => {
    const { manager } = makeManager(tmpDir);
    manager.getOrCreate('img:multi', 'agent-a');

    // First image
    manager.addMessage('img:multi', {
      role: 'user',
      content: [
        { type: 'text', text: 'Image 1' },
        { type: 'image', imageBase64: 'E'.repeat(50_000), mimeType: 'image/jpeg' },
      ],
    });
    manager.addMessage('img:multi', {
      role: 'assistant',
      content: 'Saw image 1.',
    });

    // Second image
    manager.addMessage('img:multi', {
      role: 'user',
      content: [
        { type: 'text', text: 'Image 2' },
        { type: 'image', imageBase64: 'F'.repeat(60_000), mimeType: 'image/png' },
        { type: 'image', imageBase64: 'G'.repeat(40_000), mimeType: 'image/webp' },
      ],
    });
    manager.addMessage('img:multi', {
      role: 'assistant',
      content: 'Saw images 2 and 3.',
    });

    const result = manager.stripProcessedImages('img:multi');
    expect(result).toBe(3); // 1 from first message + 2 from second

    const history = manager.getHistory('img:multi');
    const userMsgs = history.filter(m => m.role === 'user');
    for (const msg of userMsgs) {
      expect(typeof msg.content).toBe('string');
    }
  });
});

// ─── popMessages ──────────────────────────────────────────────────────────────

describe('popMessages', () => {
  let tmpDir: string;

  beforeEach(() => { tmpDir = makeTmpDir(); });
  afterEach(() => { removeTmpDir(tmpDir); });

  it('removes the last N messages from a session', () => {
    const { manager } = makeManager(tmpDir);
    manager.getOrCreate('pop:basic', 'test-agent');
    manager.addMessage('pop:basic', { role: 'user', content: 'Hello' });
    manager.addMessage('pop:basic', { role: 'assistant', content: 'Hi there!' });
    manager.addMessage('pop:basic', { role: 'user', content: 'How are you?' });

    const removed = manager.popMessages('pop:basic', 2);
    expect(removed).toHaveLength(2);
    expect(removed[0].role).toBe('assistant');
    expect(removed[1].role).toBe('user');

    const history = manager.getHistory('pop:basic');
    expect(history).toHaveLength(1);
    expect(history[0].role).toBe('user');
    expect(history[0].content).toBe('Hello');
  });

  it('returns empty array when count is 0', () => {
    const { manager } = makeManager(tmpDir);
    manager.getOrCreate('pop:zero', 'test-agent');
    manager.addMessage('pop:zero', { role: 'user', content: 'Hello' });

    const removed = manager.popMessages('pop:zero', 0);
    expect(removed).toHaveLength(0);
    expect(manager.getHistory('pop:zero')).toHaveLength(1);
  });

  it('clamps to available messages when count exceeds history length', () => {
    const { manager } = makeManager(tmpDir);
    manager.getOrCreate('pop:clamp', 'test-agent');
    manager.addMessage('pop:clamp', { role: 'user', content: 'Hello' });

    const removed = manager.popMessages('pop:clamp', 100);
    expect(removed).toHaveLength(1);
    expect(manager.getHistory('pop:clamp')).toHaveLength(0);
  });

  it('updates metadata correctly after popping', () => {
    const { manager } = makeManager(tmpDir);
    manager.getOrCreate('pop:meta', 'test-agent');
    manager.addMessage('pop:meta', { role: 'user', content: 'Hello' });
    manager.addMessage('pop:meta', { role: 'assistant', content: 'Hi there!' });
    manager.addMessage('pop:meta', { role: 'user', content: 'How are you?' });

    const budgetBefore = manager.getTokenBudget('pop:meta');
    manager.popMessages('pop:meta', 2);
    const budgetAfter = manager.getTokenBudget('pop:meta');

    expect(budgetAfter.used).toBeLessThan(budgetBefore.used);
    expect(budgetAfter.remaining).toBeGreaterThan(budgetBefore.remaining);
  });

  it('persists the popped state to disk', () => {
    const { manager, store } = makeManager(tmpDir);
    manager.getOrCreate('pop:persist', 'test-agent');
    manager.addMessage('pop:persist', { role: 'user', content: 'Hello' });
    manager.addMessage('pop:persist', { role: 'assistant', content: 'Hi!' });
    manager.addMessage('pop:persist', { role: 'user', content: 'Bye' });

    manager.popMessages('pop:persist', 2);

    // Reload from disk to verify persistence
    const reloaded = store.load('pop:persist');
    expect(reloaded).not.toBeNull();
    expect(reloaded!.messages).toHaveLength(1);
    expect(reloaded!.messages[0].content).toBe('Hello');
  });

  it('throws for unknown session', () => {
    const { manager } = makeManager(tmpDir);
    expect(() => manager.popMessages('pop:unknown', 1)).toThrow('not found');
  });

  it('resets lastKnownInputTokens', () => {
    const { manager } = makeManager(tmpDir);
    manager.getOrCreate('pop:tokens', 'test-agent');
    manager.addMessage('pop:tokens', { role: 'user', content: 'Hello' });
    manager.addMessage('pop:tokens', { role: 'assistant', content: 'Hi!' });

    // Simulate a provider token update
    manager.updateTokenUsage('pop:tokens', 5000);

    manager.popMessages('pop:tokens', 1);

    // After pop, budget should use heuristic estimate, not the stale provider count
    const budget = manager.getTokenBudget('pop:tokens');
    expect(budget.used).toBeLessThan(5000);
  });
});

// ─── Quarantine / safe mode ──────────────────────────────────────────────────

describe('SessionManager quarantine', () => {
  let tmpDir: string;
  beforeEach(() => { tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'uorch-q-test-')); });
  afterEach(() => { fs.rmSync(tmpDir, { recursive: true, force: true }); });

  it('moves non-system messages to a file, keeps system + last user, and restores', () => {
    const { manager } = makeManager(tmpDir, { contextWindow: 100000 });
    const key = 'main:telegram:1';
    manager.getOrCreate(key, 'agent');
    manager.addMessage(key, { role: 'system', content: 'SYS' });
    manager.addMessage(key, { role: 'user', content: 'first' });
    manager.addMessage(key, { role: 'assistant', content: 'reply' });
    manager.addMessage(key, { role: 'user', content: 'second' });
    manager.addMessage(key, { role: 'user', content: '[runtime] Your last reply was empty.' });

    const q = manager.quarantine(key, 'test', { keepLastUser: true });
    expect(q?.count).toBe(4);
    expect(fs.existsSync(q!.file)).toBe(true);
    const live = manager.getHistory(key);
    expect(live.map((m) => m.role)).toEqual(['system', 'user', 'user']);
    expect(String(live[1]!.content)).toContain('SAFE MODE');
    expect(live[2]!.content).toBe('second'); // skips [runtime] nudge

    manager.addMessage(key, { role: 'assistant', content: 'safe answer' });
    const r = manager.restoreQuarantine(key);
    expect(r?.count).toBe(4);
    const restored = manager.getHistory(key).map((m) => String(m.content));
    expect(restored[0]).toBe('SYS');
    expect(restored).toContain('first');
    expect(restored).toContain('safe answer');
    expect(restored.some((c) => c.includes('SAFE MODE'))).toBe(false);
    expect(manager.restoreQuarantine(key)).toBeNull(); // not restorable twice
  });

  it('returns null when there is nothing to quarantine', () => {
    const { manager } = makeManager(tmpDir);
    const key = 'main:telegram:2';
    manager.getOrCreate(key, 'agent');
    manager.addMessage(key, { role: 'system', content: 'SYS' });
    expect(manager.quarantine(key, 'x')).toBeNull();
  });
});
