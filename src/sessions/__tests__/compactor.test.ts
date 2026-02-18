/**
 * src/sessions/__tests__/compactor.test.ts
 *
 * Tests for the Compactor v1 strategy.
 *
 * The ModelRouter is mocked — no real API calls.
 * We verify the structural guarantees: preserved messages stay, old messages
 * are replaced by a summary, token counts drop.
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

function makeMockRouter(summaryText = 'Summary of old messages'): ModelRouter {
  return {
    route: vi.fn().mockResolvedValue({
      content: summaryText,
      usage: { inputTokens: 30, outputTokens: 15 },
      model: 'cheap-model',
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

// ─── Basic compaction ─────────────────────────────────────────────────────────

describe('Compactor — basic compaction', () => {
  let bus: EventBus;
  let compactor: Compactor;

  beforeEach(() => {
    bus = new EventBus();
    // contextWindow=200, recentBudget=50% = 100 tokens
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

  it('reduces message count when old messages exceed recent budget', async () => {
    // Each message is 30 tokens. Recent budget = 100 tokens.
    // 5 messages = 150 tokens total.
    // Preserved: messages that fit in 100 tokens from the end → 3 messages (90 tokens)
    // Removed: 2 oldest messages
    const messages = Array.from({ length: 5 }, (_, i) =>
      makeMessage('user', `Message ${i}`, 30),
    );
    const session = makeSession(messages);
    const router = makeMockRouter('Old stuff happened');

    const result = await compactor.compact(session, router);

    expect(result.removedCount).toBeGreaterThan(0);
    expect(result.preservedCount).toBeGreaterThan(0);
    expect(result.removedCount + result.preservedCount).toBe(5);
    expect(session.messages.length).toBeLessThan(5);
  });

  it('inserts a summary message before preserved recent messages', async () => {
    const messages = Array.from({ length: 6 }, (_, i) =>
      makeMessage(i % 2 === 0 ? 'user' : 'assistant', `Turn ${i}`, 30),
    );
    const session = makeSession(messages);
    const router = makeMockRouter('The parties discussed topics A, B, C.');

    await compactor.compact(session, router);

    // Find the summary message
    const summaryMsg = session.messages.find(m =>
      messageToText(m.content).includes('Conversation summary'),
    );
    expect(summaryMsg).toBeDefined();
    expect(summaryMsg!.role).toBe('system');
    expect(messageToText(summaryMsg!.content)).toContain('The parties discussed topics A, B, C.');
  });

  it('preserves the system prompt as the first message', async () => {
    const systemMsg = makeMessage('system', 'You are a helpful assistant.', 10);
    const bodyMessages = Array.from({ length: 6 }, (_, i) =>
      makeMessage('user', `Body ${i}`, 30),
    );
    const session = makeSession([systemMsg, ...bodyMessages]);
    const router = makeMockRouter('Body summary');

    await compactor.compact(session, router);

    expect(session.messages[0].role).toBe('system');
    expect(session.messages[0].content).toBe('You are a helpful assistant.');
  });

  it('recent messages are preserved verbatim at the end', async () => {
    // 6 messages, 30 tokens each → 180 total
    // recentBudget = 100 → 3 messages (90 tokens) preserved
    const messages = Array.from({ length: 6 }, (_, i) =>
      makeMessage('user', `Msg ${i}`, 30),
    );
    const session = makeSession(messages);
    const router = makeMockRouter('Earlier summary');

    await compactor.compact(session, router);

    // The last preserved messages should be from the end of the original list
    const preserved = session.messages.filter(m => !messageToText(m.content).includes('summary'));
    const lastPreservedContent = preserved[preserved.length - 1].content;
    expect(lastPreservedContent).toBe('Msg 5'); // original last message
  });

  it('calls the router with a summary prompt containing old message content', async () => {
    const messages = Array.from({ length: 4 }, (_, i) =>
      makeMessage('user', `Topic ${i}`, 30),
    );
    const session = makeSession(messages);
    const router = makeMockRouter();

    await compactor.compact(session, router);

    expect(router.route).toHaveBeenCalledOnce();
    const callArg = (router.route as ReturnType<typeof vi.fn>).mock.calls[0][0];
    expect(callArg.messages[0].content).toContain('Summarize this conversation');
    expect(callArg.messages[0].content).toContain('Topic 0');
  });
});

// ─── Token counts ─────────────────────────────────────────────────────────────

describe('Compactor — token count after compaction', () => {
  let bus: EventBus;

  beforeEach(() => {
    bus = new EventBus();
  });

  it('token total of session.messages is lower after compaction', async () => {
    const compactor = new Compactor(bus, makeConfig({ contextWindow: 200 }));

    const messages = Array.from({ length: 8 }, (_, i) =>
      makeMessage('user', `Message body ${i}`, 25),
    );
    const session = makeSession(messages);
    const originalTotal = session.messages.reduce((s, m) => s + m.tokenEstimate, 0);

    const router = makeMockRouter('Brief summary'); // "Brief summary" = ~3 tokens

    await compactor.compact(session, router);

    const newTotal = session.messages.reduce((s, m) => s + m.tokenEstimate, 0);
    expect(newTotal).toBeLessThan(originalTotal);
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
    const router = makeMockRouter('Summary text here');

    await compactor.compact(session, router);
    await new Promise(resolve => setTimeout(resolve, 10));

    expect(events.length).toBeGreaterThanOrEqual(1);
    expect(events[0].sessionKey).toBe('event:test');
    expect(events[0].summary).toBe('Summary text here');
    expect(events[0].removedCount).toBeGreaterThan(0);
    expect(events[0].preservedCount).toBeGreaterThan(0);
  });

  it('does NOT emit SessionCompactedEvent when nothing is removed', async () => {
    const bus = new EventBus();
    const compactor = new Compactor(bus, makeConfig({ contextWindow: 1000 }));

    const events: SessionCompactedEvent[] = [];
    bus.subscribe(SessionCompactedEvent, e => { events.push(e); });

    // Single message — nothing to compact
    const session = makeSession([makeMessage('user', 'One message', 5)]);
    const router = makeMockRouter();

    await compactor.compact(session, router);
    await new Promise(resolve => setTimeout(resolve, 10));

    expect(events).toHaveLength(0);
  });
});

// ─── Error resilience ─────────────────────────────────────────────────────────

describe('Compactor — error resilience', () => {
  it('falls back to a minimal summary when model call fails', async () => {
    const errorOutput = vi.spyOn(console, 'error').mockImplementation(() => {});
    const bus = new EventBus();
    const compactor = new Compactor(bus, makeConfig({ contextWindow: 100 }));

    const failingRouter = {
      route: vi.fn().mockRejectedValue(new Error('Model unavailable')),
    } as unknown as ModelRouter;

    const messages = Array.from({ length: 5 }, (_, i) =>
      makeMessage('user', `Msg ${i}`, 20),
    );
    const session = makeSession(messages);

    // Should not throw
    await expect(compactor.compact(session, failingRouter)).resolves.not.toThrow();

    // Fallback summary inserted
    const summaryMsg = session.messages.find(m =>
      messageToText(m.content).includes('summary generation failed'),
    );
    expect(summaryMsg).toBeDefined();

    errorOutput.mockRestore();
  });
});
