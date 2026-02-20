/**
 * src/sessions/__tests__/compactor.test.ts
 *
 * Tests for the Compactor v3 strategy (stub-free).
 *
 * v3 DELETES processed tool sequences entirely — no stubs.
 * v2 left stubs like "[Tool: exec(...) — N tokens compacted]" which the model
 * learned to mimic, generating fake tool outputs instead of making real calls.
 *
 * The ModelRouter is mocked — no real API calls.
 * We verify the structural guarantees: preserved messages stay, old messages
 * are replaced by a summary, token counts drop, NO STUBS in output.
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

// ─── Tool collapsing ──────────────────────────────────────────────────────────

/**
 * Helper: create an assistant message with tool calls.
 */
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

/**
 * Helper: create a tool result message.
 */
function makeToolResultMessage(
  toolResults: Array<{ toolCallId: string; content: string }>,
  tokenEstimate = 500,
): SessionMessage {
  // The content on tool messages mirrors the toolResults for token estimation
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
    // Pattern: user → assistant(tool) → tool_result → assistant(text)
    // The tool pair should be DELETED since the text response proves consumption.
    // v2 left stubs; v3 leaves nothing — prevents hallucination mimicry.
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
        2000, // big tool result
      ),
      makeMessage('assistant', 'Here is what the compactor does: it walks messages...', 30),
    ];

    const session = makeSession(messages);
    const router = makeMockRouter();

    await compactor.compact(session, router);

    // The 2000-token tool result should be deleted entirely
    const totalTokens = session.messages.reduce((s, m) => s + m.tokenEstimate, 0);
    expect(totalTokens).toBeLessThan(500); // way less than the 2060 original
    // The user message and assistant text should be preserved
    const textContents = session.messages
      .filter(m => m.role !== 'system')
      .map(m => messageToText(m.content));
    expect(textContents.some(c => c.includes('Read the compactor file'))).toBe(true);
    expect(textContents.some(c => c.includes('Here is what the compactor does'))).toBe(true);
    // The raw tool result should NOT be preserved
    expect(textContents.some(c => c.includes('500 lines of code'))).toBe(false);
    // NO STUBS — the critical v3 invariant
    expect(textContents.some(c => c.includes('Tool:'))).toBe(false);
    expect(textContents.some(c => c.includes('compacted'))).toBe(false);
    // No tool-role messages should remain
    expect(session.messages.filter(m => m.role === 'tool')).toHaveLength(0);
    // No assistant messages with toolCalls should remain
    expect(session.messages.filter(m => m.toolCalls && m.toolCalls.length > 0)).toHaveLength(0);
  });

  it('preserves the most recent unprocessed tool sequence', async () => {
    // Pattern: user → assistant(tool) → tool_result (NO text response yet)
    // This is the current working context — keep it intact.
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
      // No terminal message — model hasn't responded yet
    ];

    const session = makeSession(messages);
    const router = makeMockRouter();

    await compactor.compact(session, router);

    // The tool result should be preserved (not collapsed)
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

    // Tool sequence deleted — only user message and text response remain
    const nonSystem = session.messages.filter(m => m.role !== 'system');
    expect(nonSystem).toHaveLength(2); // user + assistant text
    expect(messageToText(nonSystem[0].content)).toContain('Find the PTY files');
    expect(messageToText(nonSystem[1].content)).toContain('Found the PTY files');
    // No stubs anywhere
    const allText = session.messages.map(m => messageToText(m.content)).join(' ');
    expect(allText).not.toContain('Tool:');
    expect(allText).not.toContain('compacted');
  });

  it('collapses chained tool sequences (tool → more tools → text)', async () => {
    // Pattern: user → assistant(tool) → result → assistant(tool) → result → assistant(text)
    // Both tool sequences are "processed" because each one terminates.
    const compactor = new Compactor(bus, makeConfig({ contextWindow: 10000 }));

    const messages = [
      makeMessage('user', 'Fix the bug', 10),
      // First tool chain
      makeToolCallMessage(
        [{ id: 'tc1', name: 'read', arguments: { path: 'bug.ts' } }],
        'Let me look...',
        15,
      ),
      makeToolResultMessage(
        [{ toolCallId: 'tc1', content: '{"content": "buggy code here"}' }],
        1000,
      ),
      // Second tool chain (model saw first result, decided to do more)
      makeToolCallMessage(
        [{ id: 'tc2', name: 'edit', arguments: { path: 'bug.ts' } }],
        'I see the issue, fixing...',
        15,
      ),
      makeToolResultMessage(
        [{ toolCallId: 'tc2', content: '{"success": true}' }],
        500,
      ),
      // Final text response
      makeMessage('assistant', 'Fixed the null pointer in bug.ts', 20),
    ];

    const session = makeSession(messages);
    const router = makeMockRouter();

    await compactor.compact(session, router);

    // Both tool sequences should be collapsed
    const toolMsgs = session.messages.filter(m => m.role === 'tool');
    expect(toolMsgs).toHaveLength(0);
    // The text responses (user + assistant text) should be there
    const texts = session.messages.map(m => messageToText(m.content));
    expect(texts.some(t => t.includes('Fix the bug'))).toBe(true);
    expect(texts.some(t => t.includes('Fixed the null pointer'))).toBe(true);
  });

  it('dramatically reduces token count in tool-heavy sessions', async () => {
    // Simulate a realistic session: 95% tool calls
    const compactor = new Compactor(bus, makeConfig({ contextWindow: 100000 }));

    const messages: SessionMessage[] = [
      makeMessage('user', 'Implement the feature', 10),
    ];

    // Simulate 20 tool call rounds, each with big outputs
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

    // Final text response
    messages.push(makeMessage('assistant', 'Feature implemented successfully.', 10));
    messages.push(makeMessage('user', 'Great, now test it', 8));

    const session = makeSession(messages);
    const originalTotal = session.messages.reduce((s, m) => s + m.tokenEstimate, 0);
    expect(originalTotal).toBeGreaterThan(20000); // mostly tool tokens

    const router = makeMockRouter();
    await compactor.compact(session, router);

    const compactedTotal = session.messages.reduce((s, m) => s + m.tokenEstimate, 0);

    // Should achieve at least 80% reduction (even better now — no stubs at all)
    expect(compactedTotal).toBeLessThan(originalTotal * 0.2);
    // User messages and final text should survive
    const texts = session.messages.map(m => messageToText(m.content));
    expect(texts.some(t => t.includes('Implement the feature'))).toBe(true);
    expect(texts.some(t => t.includes('Feature implemented'))).toBe(true);
    expect(texts.some(t => t.includes('now test it'))).toBe(true);
    // NO stubs — nothing for the model to mimic
    expect(texts.some(t => t.includes('Tool:'))).toBe(false);
    expect(texts.some(t => t.includes('compacted'))).toBe(false);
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
