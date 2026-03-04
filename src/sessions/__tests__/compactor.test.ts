/**
 * src/sessions/__tests__/compactor.test.ts
 *
 * Tests for the Compactor v4 strategy (narrative layering + stub-free).
 *
 * v4 adds narrative layering: old messages → one-liners → narrative → gone.
 * v3 DELETES processed tool sequences entirely — no stubs.
 *
 * The ModelRouter is mocked — no real API calls.
 * We verify structural guarantees: preserved messages stay, narrative layers
 * are generated, token counts drop, NO STUBS in output.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { EventBus, messageToText } from '../../core/index.js';
import { Compactor } from '../compactor.js';
import { SessionCompactedEvent } from '../session-events.js';
import type { Session, SessionMessage, SessionConfig } from '../types.js';
import type { ModelRouter } from '../../providers/index.js';

// ─── Helpers ──────────────────────────────────────────────────────────────────

function makeConfig(overrides?: Partial<SessionConfig>): SessionConfig {
  return {
    contextWindow: 200,   // small for tests
    softThreshold: 0.8,
    hardThreshold: 0.95,
    ...overrides,
  };
}

function makeSession(messages: SessionMessage[], key = 'test:session'): Session {
  const totalTokens = messages.reduce((s, m) => s + m.tokenEstimate, 0);
  return {
    key,
    agentId: 'agent-test',
    createdAt: Date.now(),
    lastActiveAt: Date.now(),
    messages: [...messages],
    metadata: {
      totalTokens,
      messageCount: messages.length,
      model: 'test-model',
      compactionCount: 0,
    },
  };
}

function makeMessage(
  role: SessionMessage['role'],
  content: string,
  tokenEstimate?: number,
): SessionMessage {
  return {
    id: crypto.randomUUID(),
    role,
    content,
    timestamp: Date.now(),
    tokenEstimate: tokenEstimate ?? Math.ceil(content.length / 4),
  };
}

/**
 * Mock router that tracks calls and returns configurable responses.
 * Distinguishes between one-liner, narrative, and summary calls by prompt content.
 */
function makeMockRouter(overrides?: {
  oneLinerResponse?: string;
  narrativeResponse?: string;
  summaryResponse?: string;
}): ModelRouter {
  const defaults = {
    oneLinerResponse: '[User] Said something\n[Assistant] Responded to it',
    narrativeResponse: 'The user and assistant had a conversation about various topics.',
    summaryResponse: 'Summary of old messages',
  };
  const opts = { ...defaults, ...overrides };

  return {
    route: vi.fn().mockImplementation(async (req: { messages: Array<{ content: string }> }) => {
      const prompt = req.messages[0]?.content ?? '';
      let content: string;

      if (prompt.includes('Reduce each message')) {
        content = opts.oneLinerResponse;
      } else if (prompt.includes('Compose these conversation notes')) {
        content = opts.narrativeResponse;
      } else {
        content = opts.summaryResponse;
      }

      return {
        content,
        usage: { inputTokens: 30, outputTokens: 15 },
        model: 'cheap-model',
        stopReason: 'end',
      };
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

// ─── Basic compaction ─────────────────────────────────────────────────────────

describe('Compactor — basic compaction', () => {
  let bus: EventBus;
  let compactor: Compactor;

  beforeEach(() => {
    bus = new EventBus();
    compactor = new Compactor(bus, makeConfig({ contextWindow: 200 }));
  });

  it('does nothing to a single-message session', async () => {
    const session = makeSession([makeMessage('user', 'Just one message')]);
    const router = makeMockRouter();

    const result = await compactor.compact(session, router);

    expect(result.removedCount).toBe(0);
    expect(result.preservedCount).toBe(1);
    expect(session.messages).toHaveLength(1);
    expect(router.route).not.toHaveBeenCalled();
  });

  it('preserves the system prompt as the first message', async () => {
    const systemMsg = makeMessage('system', 'You are a helpful assistant.', 10);
    const bodyMessages = Array.from({ length: 6 }, (_, i) =>
      makeMessage('user', `Body ${i}`, 30),
    );
    const session = makeSession([systemMsg, ...bodyMessages]);
    const router = makeMockRouter();

    await compactor.compact(session, router);

    expect(session.messages[0].role).toBe('system');
    expect(session.messages[0].content).toBe('You are a helpful assistant.');
  });

  it('recent messages are preserved verbatim at the end', async () => {
    // Create enough messages to trigger compaction
    const messages = Array.from({ length: 6 }, (_, i) =>
      makeMessage('user', `Msg ${i}`, 30),
    );
    const session = makeSession(messages);
    const router = makeMockRouter();

    await compactor.compact(session, router);

    // The last message should always be the original last message
    const nonSystem = session.messages.filter(
      m => m.role !== 'system' || !messageToText(m.content).includes('['),
    );
    const lastContent = nonSystem[nonSystem.length - 1]?.content;
    expect(lastContent).toBe('Msg 5');
  });
});

// ─── Narrative layering ──────────────────────────────────────────────────────

describe('Compactor — narrative layering', () => {
  let bus: EventBus;

  beforeEach(() => {
    bus = new EventBus();
  });

  it('does not layer sessions under the full-fidelity window', async () => {
    // 20 messages — under the 30-message FULL_FIDELITY_WINDOW
    const compactor = new Compactor(bus, makeConfig({ contextWindow: 10000 }));

    const messages = Array.from({ length: 20 }, (_, i) =>
      makeMessage(i % 2 === 0 ? 'user' : 'assistant', `Turn ${i}`, 15),
    );
    const session = makeSession(messages);
    const router = makeMockRouter();

    await compactor.compact(session, router);

    // No model calls needed for such a small session
    expect(router.route).not.toHaveBeenCalled();
    // All messages preserved
    const nonSystem = session.messages.filter(m => m.role !== 'system');
    expect(nonSystem).toHaveLength(20);
  });

  it('generates one-liners for messages outside the fidelity window', async () => {
    // 50 messages — 20 over the 30-message window → one-liners needed
    const compactor = new Compactor(bus, makeConfig({ contextWindow: 50000 }));

    const messages = Array.from({ length: 50 }, (_, i) =>
      makeMessage(i % 2 === 0 ? 'user' : 'assistant', `Discussion point ${i}`, 15),
    );
    const session = makeSession(messages);
    const router = makeMockRouter({
      oneLinerResponse: Array.from({ length: 20 }, (_, i) =>
        `[${i % 2 === 0 ? 'User' : 'Assistant'}] Discussed point ${i}`,
      ).join('\n'),
    });

    await compactor.compact(session, router);

    // Should have called router for one-liner generation
    expect(router.route).toHaveBeenCalled();
    const calls = (router.route as ReturnType<typeof vi.fn>).mock.calls;
    const oneLinerCall = calls.find(
      (c: Array<{ messages: Array<{ content: string }> }>) =>
        c[0].messages[0].content.includes('Reduce each message'),
    );
    expect(oneLinerCall).toBeDefined();

    // Session should contain a one-liner system message
    const gistMsg = session.messages.find(m =>
      messageToText(m.content).includes('conversation gist'),
    );
    expect(gistMsg).toBeDefined();
    expect(gistMsg!.role).toBe('system');
  });

  it('generates narrative for sessions with many older messages', async () => {
    // 120 messages — 90 outside window, >50 one-liner threshold → narration needed
    const compactor = new Compactor(bus, makeConfig({ contextWindow: 100000 }));

    const messages = Array.from({ length: 120 }, (_, i) =>
      makeMessage(i % 2 === 0 ? 'user' : 'assistant', `Point ${i}`, 10),
    );
    const session = makeSession(messages);
    const router = makeMockRouter({
      oneLinerResponse: Array.from({ length: 90 }, (_, i) =>
        `[${i % 2 === 0 ? 'User' : 'Assistant'}] Point ${i}`,
      ).join('\n'),
      narrativeResponse: 'The session covered points 0 through 39, discussing various topics in depth.',
    });

    await compactor.compact(session, router);

    // Should have narrative + one-liners + full fidelity
    const narrativeMsg = session.messages.find(m =>
      messageToText(m.content).includes('Conversation narrative'),
    );
    expect(narrativeMsg).toBeDefined();
    expect(messageToText(narrativeMsg!.content)).toContain('points 0 through 39');

    const gistMsg = session.messages.find(m =>
      messageToText(m.content).includes('conversation gist'),
    );
    expect(gistMsg).toBeDefined();
  });

  it('dramatically reduces token count in long conversational sessions', async () => {
    const compactor = new Compactor(bus, makeConfig({ contextWindow: 100000 }));

    // 80 messages, 100 tokens each = 8000 tokens
    const messages = Array.from({ length: 80 }, (_, i) =>
      makeMessage(
        i % 2 === 0 ? 'user' : 'assistant',
        'x'.repeat(400), // ~100 tokens each
        100,
      ),
    );
    const session = makeSession(messages);
    const originalTotal = session.messages.reduce((s, m) => s + m.tokenEstimate, 0);

    const router = makeMockRouter({
      oneLinerResponse: Array.from({ length: 50 }, (_, i) =>
        `[${i % 2 === 0 ? 'User' : 'Assistant'}] Said something about point ${i}`,
      ).join('\n'),
    });

    await compactor.compact(session, router);

    const compactedTotal = session.messages.reduce((s, m) => s + m.tokenEstimate, 0);
    // Should be significantly smaller — 50 old messages × 100 tokens → ~50 one-liner tokens
    expect(compactedTotal).toBeLessThan(originalTotal * 0.6);
  });
});

// ─── Tool deletion (v3, no stubs) ────────────────────────────────────────────

function makeToolCallMessage(
  toolCalls: Array<{ id: string; name: string; arguments: Record<string, unknown> }>,
  content = '',
  tokenEstimate = 50,
): SessionMessage {
  return {
    id: crypto.randomUUID(),
    role: 'assistant',
    content,
    toolCalls,
    timestamp: Date.now(),
    tokenEstimate,
  };
}

function makeToolResultMessage(
  toolResults: Array<{ toolCallId: string; content: string }>,
  tokenEstimate = 500,
): SessionMessage {
  const content = JSON.stringify(toolResults);
  return {
    id: crypto.randomUUID(),
    role: 'tool',
    content,
    toolResults,
    timestamp: Date.now(),
    tokenEstimate,
  };
}

describe('Compactor — tool deletion (v3, no stubs)', () => {
  let bus: EventBus;

  beforeEach(() => {
    bus = new EventBus();
  });

  it('deletes processed tool pairs entirely — no stubs', async () => {
    const compactor = new Compactor(bus, makeConfig({ contextWindow: 10000 }));

    const messages = [
      makeMessage('user', 'Read the compactor file', 10),
      makeToolCallMessage(
        [{ id: 'tc1', name: 'read', arguments: { path: 'compactor.ts' } }],
        'Let me read that file.',
        20,
      ),
      makeToolResultMessage(
        [{ toolCallId: 'tc1', content: '{"content": "... 500 lines of code ..."}' }],
        2000,
      ),
      makeMessage('assistant', 'Here is what the compactor does: it walks messages...', 30),
    ];

    const session = makeSession(messages);
    const router = makeMockRouter();

    await compactor.compact(session, router);

    const totalTokens = session.messages.reduce((s, m) => s + m.tokenEstimate, 0);
    expect(totalTokens).toBeLessThan(500);
    const textContents = session.messages
      .filter(m => m.role !== 'system')
      .map(m => messageToText(m.content));
    expect(textContents.some(c => c.includes('Read the compactor file'))).toBe(true);
    expect(textContents.some(c => c.includes('Here is what the compactor does'))).toBe(true);
    expect(textContents.some(c => c.includes('500 lines of code'))).toBe(false);
    // NO STUBS
    expect(textContents.some(c => c.includes('Tool:'))).toBe(false);
    expect(session.messages.filter(m => m.role === 'tool')).toHaveLength(0);
    expect(session.messages.filter(m => m.toolCalls && m.toolCalls.length > 0)).toHaveLength(0);
  });

  it('preserves the most recent unprocessed tool sequence', async () => {
    const compactor = new Compactor(bus, makeConfig({ contextWindow: 10000 }));

    const messages = [
      makeMessage('user', 'Check the logs', 10),
      makeToolCallMessage(
        [{ id: 'tc1', name: 'exec', arguments: { command: 'tail -f /var/log/syslog' } }],
        '',
        15,
      ),
      makeToolResultMessage(
        [{ toolCallId: 'tc1', content: '{"stdout": "... big log output ..."}' }],
        1500,
      ),
    ];

    const session = makeSession(messages);
    const router = makeMockRouter();

    await compactor.compact(session, router);

    const toolMsg = session.messages.find(m => m.role === 'tool');
    expect(toolMsg).toBeDefined();
    expect(toolMsg!.tokenEstimate).toBe(1500);
  });

  it('deletes multi-tool calls entirely', async () => {
    const compactor = new Compactor(bus, makeConfig({ contextWindow: 10000 }));

    const messages = [
      makeMessage('user', 'Find the PTY files', 10),
      makeToolCallMessage(
        [
          { id: 'tc1', name: 'exec', arguments: { command: 'find . -name "*pty*"' } },
          { id: 'tc2', name: 'exec', arguments: { command: 'grep -r "pty" src/' } },
        ],
        '',
        20,
      ),
      makeToolResultMessage(
        [
          { toolCallId: 'tc1', content: '{"stdout": "src/pty.ts\\nsrc/pty-manager.ts"}' },
          { toolCallId: 'tc2', content: '{"stdout": "... many grep matches ..."}' },
        ],
        3000,
      ),
      makeMessage('assistant', 'Found the PTY files in src/', 15),
    ];

    const session = makeSession(messages);
    const router = makeMockRouter();

    await compactor.compact(session, router);

    const nonSystem = session.messages.filter(m => m.role !== 'system');
    expect(nonSystem).toHaveLength(2);
    expect(messageToText(nonSystem[0].content)).toContain('Find the PTY files');
    expect(messageToText(nonSystem[1].content)).toContain('Found the PTY files');
    const allText = session.messages.map(m => messageToText(m.content)).join(' ');
    expect(allText).not.toContain('Tool:');
  });

  it('collapses chained tool sequences (tool → more tools → text)', async () => {
    const compactor = new Compactor(bus, makeConfig({ contextWindow: 10000 }));

    const messages = [
      makeMessage('user', 'Fix the bug', 10),
      makeToolCallMessage(
        [{ id: 'tc1', name: 'read', arguments: { path: 'bug.ts' } }],
        'Let me look...',
        15,
      ),
      makeToolResultMessage(
        [{ toolCallId: 'tc1', content: '{"content": "buggy code here"}' }],
        1000,
      ),
      makeToolCallMessage(
        [{ id: 'tc2', name: 'edit', arguments: { path: 'bug.ts' } }],
        'I see the issue, fixing...',
        15,
      ),
      makeToolResultMessage(
        [{ toolCallId: 'tc2', content: '{"success": true}' }],
        500,
      ),
      makeMessage('assistant', 'Fixed the null pointer in bug.ts', 20),
    ];

    const session = makeSession(messages);
    const router = makeMockRouter();

    await compactor.compact(session, router);

    const toolMsgs = session.messages.filter(m => m.role === 'tool');
    expect(toolMsgs).toHaveLength(0);
    const texts = session.messages.map(m => messageToText(m.content));
    expect(texts.some(t => t.includes('Fix the bug'))).toBe(true);
    expect(texts.some(t => t.includes('Fixed the null pointer'))).toBe(true);
  });

  it('dramatically reduces token count in tool-heavy sessions', async () => {
    const compactor = new Compactor(bus, makeConfig({ contextWindow: 100000 }));

    const messages: SessionMessage[] = [
      makeMessage('user', 'Implement the feature', 10),
    ];

    for (let i = 0; i < 20; i++) {
      messages.push(
        makeToolCallMessage(
          [{ id: `tc${i}`, name: 'exec', arguments: { command: `make step${i}` } }],
          i === 0 ? 'Starting implementation...' : '',
          15,
        ),
      );
      messages.push(
        makeToolResultMessage(
          [{ toolCallId: `tc${i}`, content: `{"stdout": "${'x'.repeat(4000)}"}` }],
          1000,
        ),
      );
    }

    messages.push(makeMessage('assistant', 'Feature implemented successfully.', 10));
    messages.push(makeMessage('user', 'Great, now test it', 8));

    const session = makeSession(messages);
    const originalTotal = session.messages.reduce((s, m) => s + m.tokenEstimate, 0);
    expect(originalTotal).toBeGreaterThan(20000);

    const router = makeMockRouter();
    await compactor.compact(session, router);

    const compactedTotal = session.messages.reduce((s, m) => s + m.tokenEstimate, 0);
    expect(compactedTotal).toBeLessThan(originalTotal * 0.2);
    const texts = session.messages.map(m => messageToText(m.content));
    expect(texts.some(t => t.includes('Implement the feature'))).toBe(true);
    expect(texts.some(t => t.includes('Feature implemented'))).toBe(true);
    expect(texts.some(t => t.includes('now test it'))).toBe(true);
    expect(texts.some(t => t.includes('Tool:'))).toBe(false);
  });
});

// ─── Events ───────────────────────────────────────────────────────────────────

describe('Compactor — events', () => {
  it('emits SessionCompactedEvent when messages are removed', async () => {
    const bus = new EventBus();
    const compactor = new Compactor(bus, makeConfig({ contextWindow: 100 }));

    const events: SessionCompactedEvent[] = [];
    bus.subscribe(SessionCompactedEvent, e => { events.push(e); });

    const messages = Array.from({ length: 5 }, (_, i) =>
      makeMessage('user', `Text ${i}`, 20),
    );
    const session = makeSession(messages, 'event:test');
    const router = makeMockRouter();

    await compactor.compact(session, router);
    await new Promise(resolve => setTimeout(resolve, 10));

    expect(events.length).toBeGreaterThanOrEqual(1);
    expect(events[0].sessionKey).toBe('event:test');
    expect(events[0].removedCount).toBeGreaterThan(0);
    expect(events[0].preservedCount).toBeGreaterThan(0);
  });

  it('does NOT emit SessionCompactedEvent when nothing is removed', async () => {
    const bus = new EventBus();
    const compactor = new Compactor(bus, makeConfig({ contextWindow: 1000 }));

    const events: SessionCompactedEvent[] = [];
    bus.subscribe(SessionCompactedEvent, e => { events.push(e); });

    const session = makeSession([makeMessage('user', 'One message', 5)]);
    const router = makeMockRouter();

    await compactor.compact(session, router);
    await new Promise(resolve => setTimeout(resolve, 10));

    expect(events).toHaveLength(0);
  });
});

// ─── Error resilience ─────────────────────────────────────────────────────────

describe('Compactor — error resilience', () => {
  it('falls back to mechanical one-liners when model call fails', async () => {
    const errorOutput = vi.spyOn(console, 'error').mockImplementation(() => {});
    const bus = new EventBus();
    const compactor = new Compactor(bus, makeConfig({ contextWindow: 100 }));

    const failingRouter = {
      route: vi.fn().mockRejectedValue(new Error('Model unavailable')),
    } as unknown as ModelRouter;

    // Enough messages to trigger narrative layering (>30)
    const messages = Array.from({ length: 40 }, (_, i) =>
      makeMessage('user', `Msg ${i}`, 5),
    );
    const session = makeSession(messages);

    // Should not throw
    await expect(compactor.compact(session, failingRouter)).resolves.not.toThrow();

    // Session should still have messages (mechanical fallback)
    expect(session.messages.length).toBeGreaterThan(0);

    errorOutput.mockRestore();
  });
});

// ─── Lock-aware compaction (v4.1) ─────────────────────────────────────────────

describe('Compactor — lock-aware tool preservation', () => {
  let bus: EventBus;

  beforeEach(() => {
    bus = new EventBus();
  });

  it('preserves tool sequences within an active lock zone', async () => {
    const compactor = new Compactor(bus, makeConfig({ contextWindow: 10000 }));

    const messages = [
      makeMessage('user', 'Fix the compactor', 10),
      // lock_claim → starts a lock zone
      makeToolCallMessage(
        [{ id: 'tc-lock', name: 'lock_claim', arguments: { repoDir: '/repo', paths: ['src/'] } }],
        'Let me claim the files.',
        15,
      ),
      makeToolResultMessage(
        [{ toolCallId: 'tc-lock', content: '{"status":"success"}' }],
        20,
      ),
      // Tool work inside the lock zone
      makeToolCallMessage(
        [{ id: 'tc1', name: 'read', arguments: { path: 'compactor.ts' } }],
        'Reading the file...',
        15,
      ),
      makeToolResultMessage(
        [{ toolCallId: 'tc1', content: '{"content": "... 500 lines of code ..."}' }],
        2000,
      ),
      makeMessage('assistant', 'I see the issue in the compactor.', 20),
      // More tool work — still inside lock zone (no release yet)
      makeToolCallMessage(
        [{ id: 'tc2', name: 'edit', arguments: { path: 'compactor.ts' } }],
        'Fixing it now...',
        15,
      ),
      makeToolResultMessage(
        [{ toolCallId: 'tc2', content: '{"success": true}' }],
        50,
      ),
      makeMessage('assistant', 'Fixed the bug.', 10),
    ];

    const session = makeSession(messages);
    const router = makeMockRouter();

    await compactor.compact(session, router);

    // Tool messages should still be present — lock zone is active
    const toolMsgs = session.messages.filter(m => m.role === 'tool');
    expect(toolMsgs.length).toBeGreaterThan(0);

    // The read result with the big payload should survive
    const allText = session.messages.map(m => messageToText(m.content)).join(' ');
    expect(allText).toContain('500 lines of code');
  });

  it('deletes tool sequences in released (closed) lock zones', async () => {
    const compactor = new Compactor(bus, makeConfig({ contextWindow: 10000 }));

    const messages = [
      makeMessage('user', 'Fix the compactor', 10),
      // lock_claim
      makeToolCallMessage(
        [{ id: 'tc-lock', name: 'lock_claim', arguments: { repoDir: '/repo', paths: ['src/'] } }],
        'Claiming files.',
        15,
      ),
      makeToolResultMessage(
        [{ toolCallId: 'tc-lock', content: '{"status":"success"}' }],
        20,
      ),
      // Tool work
      makeToolCallMessage(
        [{ id: 'tc1', name: 'read', arguments: { path: 'compactor.ts' } }],
        '',
        15,
      ),
      makeToolResultMessage(
        [{ toolCallId: 'tc1', content: '{"content": "... big file ..."}' }],
        2000,
      ),
      makeMessage('assistant', 'Done reading.', 10),
      // lock_release → closes the zone
      makeToolCallMessage(
        [{ id: 'tc-release', name: 'lock_release', arguments: { repoDir: '/repo' } }],
        'Releasing lock.',
        15,
      ),
      makeToolResultMessage(
        [{ toolCallId: 'tc-release', content: '{"released": true}' }],
        20,
      ),
      makeMessage('assistant', 'All done, lock released.', 10),
    ];

    const session = makeSession(messages);
    const router = makeMockRouter();

    await compactor.compact(session, router);

    // Tool sequences should be deleted — lock zone was released
    const toolMsgs = session.messages.filter(m => m.role === 'tool');
    expect(toolMsgs).toHaveLength(0);

    // The big file content should be gone
    const allText = session.messages.map(m => messageToText(m.content)).join(' ');
    expect(allText).not.toContain('big file');
  });

  it('preserves only the active zone when mixed with released zones', async () => {
    const compactor = new Compactor(bus, makeConfig({ contextWindow: 10000 }));

    const messages = [
      makeMessage('user', 'First task', 10),
      // First lock zone (released)
      makeToolCallMessage(
        [{ id: 'tc-lock1', name: 'lock_claim', arguments: { repoDir: '/repo', paths: ['a.ts'] } }],
        '',
        10,
      ),
      makeToolResultMessage([{ toolCallId: 'tc-lock1', content: '{"status":"success"}' }], 10),
      makeToolCallMessage(
        [{ id: 'tc-old', name: 'read', arguments: { path: 'a.ts' } }],
        '',
        10,
      ),
      makeToolResultMessage([{ toolCallId: 'tc-old', content: '{"content":"old data"}' }], 500),
      makeMessage('assistant', 'Read the old file.', 10),
      makeToolCallMessage(
        [{ id: 'tc-rel1', name: 'lock_release', arguments: { repoDir: '/repo' } }],
        '',
        10,
      ),
      makeToolResultMessage([{ toolCallId: 'tc-rel1', content: '{"released":true}' }], 10),
      makeMessage('assistant', 'Released first lock.', 10),

      makeMessage('user', 'Second task', 10),
      // Second lock zone (active — no release)
      makeToolCallMessage(
        [{ id: 'tc-lock2', name: 'lock_claim', arguments: { repoDir: '/repo', paths: ['b.ts'] } }],
        '',
        10,
      ),
      makeToolResultMessage([{ toolCallId: 'tc-lock2', content: '{"status":"success"}' }], 10),
      makeToolCallMessage(
        [{ id: 'tc-new', name: 'read', arguments: { path: 'b.ts' } }],
        '',
        10,
      ),
      makeToolResultMessage([{ toolCallId: 'tc-new', content: '{"content":"new data"}' }], 500),
      makeMessage('assistant', 'Read the new file.', 10),
    ];

    const session = makeSession(messages);
    const router = makeMockRouter();

    await compactor.compact(session, router);

    const allText = session.messages.map(m => messageToText(m.content)).join(' ');

    // Old data from released zone should be gone
    expect(allText).not.toContain('old data');

    // New data from active zone should survive
    expect(allText).toContain('new data');
  });

  it('extends the full-fidelity window back to include active lock zones', async () => {
    // Create a session where the lock zone starts early enough that it's
    // outside the normal FULL_FIDELITY_WINDOW of 30 messages
    const compactor = new Compactor(bus, makeConfig({ contextWindow: 100000 }));

    const messages: SessionMessage[] = [];

    // Message 0: lock_claim at the very start
    messages.push(
      makeToolCallMessage(
        [{ id: 'tc-lock', name: 'lock_claim', arguments: { repoDir: '/repo', paths: ['src/'] } }],
        'Starting work.',
        10,
      ),
    );
    messages.push(
      makeToolResultMessage([{ toolCallId: 'tc-lock', content: '{"status":"success"}' }], 10),
    );

    // Messages 2-41: 40 user/assistant pairs (well beyond the 30-message window)
    for (let i = 0; i < 40; i++) {
      messages.push(makeMessage(i % 2 === 0 ? 'user' : 'assistant', `Turn ${i}`, 10));
    }

    const session = makeSession(messages);
    const router = makeMockRouter();

    await compactor.compact(session, router);

    // Because the lock zone starts at index 0 and is active (no release),
    // the full fidelity window should extend all the way back.
    // No one-liners or narrative should be generated for locked content.
    expect(router.route).not.toHaveBeenCalled();

    // All messages should be preserved
    const nonSystem = session.messages.filter(m => m.role !== 'system');
    expect(nonSystem).toHaveLength(42); // 2 lock messages + 40 body messages
  });
});
