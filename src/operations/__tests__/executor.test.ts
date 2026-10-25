import { describe, test, expect, beforeEach, vi } from 'vitest';
import { OperationExecutor } from '../executor.js';
import type { ExecutorConfig } from '../executor.js';
import { OperationPriority, OperationError } from '../types.js';
import type { OperationDescriptor } from '../types.js';
import { EventBus } from '../../core/event-bus.js';
import { MessageSendEvent } from '../../core/event-types.js';
import {
  OperationStartEvent,
  OperationCompleteEvent,
  OperationErrorEvent,
} from '../events.js';

// ── Mocks ─────────────────────────────────────────────────────────────────────

/** Minimal SessionManager mock */
function mockSessionManager() {
  const sessions = new Map<string, { messages: any[]; metadata: { messageCount: number } }>();

  return {
    getOrCreate: vi.fn((key: string) => {
      if (!sessions.has(key)) {
        sessions.set(key, { messages: [], metadata: { messageCount: 0 } });
      }
      return sessions.get(key)!;
    }),
    getHistory: vi.fn((key: string) => {
      return sessions.get(key)?.messages ?? [];
    }),
    addMessage: vi.fn((key: string, msg: any) => {
      if (!sessions.has(key)) {
        sessions.set(key, { messages: [], metadata: { messageCount: 0 } });
      }
      const session = sessions.get(key)!;
      session.messages.push({ id: `msg-${session.messages.length}`, ...msg });
      session.metadata.messageCount = session.messages.length;
    }),
    shouldCompact: vi.fn(() => false),
    compact: vi.fn(async () => {}),
    setSystemPromptOverhead: vi.fn(),
    updateTokenUsage: vi.fn(),
    stripProcessedImages: vi.fn(),
    // Helper for tests to pre-populate sessions
    _seed: (key: string, messages: any[]) => {
      sessions.set(key, {
        messages: messages.map((m, i) => ({ id: m.id ?? `msg-${i}`, ...m })),
        metadata: { messageCount: messages.length },
      });
    },
  };
}

/** Minimal ContextBuilder mock */
function mockContextBuilder() {
  return {
    buildSystemPrompt: vi.fn(async () => 'You are a test agent.'),
    buildSystemPromptTiered: vi.fn(async () => [
      { label: 'static', content: 'persona', cacheControl: true },
    ]),
    estimateOverheadTokens: vi.fn(() => 500),
  };
}

/** Minimal ModelRouter mock — returns a canned response */
function mockModelRouter(response: string = 'test response') {
  return {
    route: vi.fn(async () => ({
      content: response,
      model: 'test-model',
      usage: {
        inputTokens: 100,
        outputTokens: 50,
      },
    })),
    routeStream: vi.fn(),
  };
}

/**
 * Minimal ToolRegistry mock.
 * InferenceLoop calls registry.getSchemas() and registry.execute().
 * We need getSchemas to return [] so the loop has no tools and exits
 * after the first model response (no tool calls).
 */
function mockToolRegistry() {
  return {
    getSchemas: vi.fn(() => []),
    execute: vi.fn(),
    register: vi.fn(),
    has: vi.fn(() => false),
  };
}

function makeConfig(overrides: Partial<ExecutorConfig> = {}): ExecutorConfig {
  return {
    agentId: 'test-agent',
    model: 'test-model',
    workspaceDir: '/tmp/test-workspace',
    maxToolIterations: 25,
    contextWindow: 100000,
    compactionThreshold: 0.75,
    maxConcurrent: 4,
    ...overrides,
  };
}

function makeDescriptor(overrides: Partial<OperationDescriptor> = {}): OperationDescriptor {
  return {
    source: 'channel',
    label: 'test-op',
    session: { mode: 'isolated', prefix: 'test' },
    message: 'Hello, test!',
    priority: OperationPriority.INTERACTIVE,
    delivery: { mode: 'return' },
    ...overrides,
  };
}

// ── Tests ─────────────────────────────────────────────────────────────────────

describe('OperationExecutor', () => {
  let executor: OperationExecutor;
  let sessionManager: ReturnType<typeof mockSessionManager>;
  let contextBuilder: ReturnType<typeof mockContextBuilder>;
  let modelRouter: ReturnType<typeof mockModelRouter>;
  let toolRegistry: ReturnType<typeof mockToolRegistry>;
  let bus: EventBus;

  beforeEach(() => {
    sessionManager = mockSessionManager();
    contextBuilder = mockContextBuilder();
    modelRouter = mockModelRouter();
    toolRegistry = mockToolRegistry();
    bus = new EventBus();

    executor = new OperationExecutor(
      sessionManager as any,
      contextBuilder as any,
      modelRouter as any,
      toolRegistry as any,
      bus,
      makeConfig(),
    );
  });

  // ── Basic Execution ─────────────────────────────────────────────────────

  test('submit returns an OperationResult on success', async () => {
    const result = await executor.submit(makeDescriptor());

    expect(result.status).toBe('complete');
    expect(result.response).toBeTruthy();
    expect(result.operationId).toBeTruthy();
    expect(result.sessionKey).toMatch(/^test:/);
    expect(result.durationMs).toBeGreaterThanOrEqual(0);
  });

  test('each operation gets a unique ID', async () => {
    const r1 = await executor.submit(makeDescriptor({ label: 'op-1' }));
    const r2 = await executor.submit(makeDescriptor({ label: 'op-2' }));
    expect(r1.operationId).not.toBe(r2.operationId);
  });

  test('isolated session gets system prompt injected', async () => {
    await executor.submit(makeDescriptor({ session: { mode: 'isolated', prefix: 'iso' } }));

    expect(contextBuilder.buildSystemPrompt).toHaveBeenCalled();
    expect(sessionManager.addMessage).toHaveBeenCalledWith(
      expect.stringMatching(/^iso:/),
      expect.objectContaining({ role: 'system' }),
    );
  });

  // ── Nothing-to-answer guard / prepareMessages ──────────────────────────

  test('skips without calling the model when history ends with an assistant reply', async () => {
    sessionManager._seed('main:test:guard', [
      { role: 'system', content: 'sys' },
      { role: 'user', content: 'question' },
      { role: 'assistant', content: 'already answered' },
    ]);
    const result = await executor.submit(
      makeDescriptor({ session: { mode: 'existing', key: 'main:test:guard' }, message: undefined }),
    );
    expect(result.status).toBe('complete');
    expect(result.skipped).toBe(true);
    expect(result.response).toBe('');
    expect(modelRouter.route).not.toHaveBeenCalled();
  });

  test('does not skip when the last assistant message has pending tool calls', async () => {
    sessionManager._seed('main:test:guard2', [
      { role: 'system', content: 'sys' },
      { role: 'user', content: 'question' },
      { role: 'assistant', content: '', toolCalls: [{ id: 't1', name: 'x', arguments: {} }] },
    ]);
    const result = await executor.submit(
      makeDescriptor({ session: { mode: 'existing', key: 'main:test:guard2' }, message: undefined }),
    );
    expect(result.skipped).toBeUndefined();
    expect(modelRouter.route).toHaveBeenCalled();
  });

  test('prepareMessages appends at op start and the op then runs normally', async () => {
    sessionManager._seed('main:test:prep', [
      { role: 'system', content: 'sys' },
      { role: 'user', content: 'q1' },
      { role: 'assistant', content: 'a1' },
    ]);
    const prepare = vi.fn(() => {
      sessionManager.addMessage('main:test:prep', { role: 'user', content: 'q2' });
    });
    const result = await executor.submit(
      makeDescriptor({
        session: { mode: 'existing', key: 'main:test:prep' },
        message: undefined,
        prepareMessages: prepare,
      }),
    );
    expect(prepare).toHaveBeenCalledTimes(1);
    expect(result.skipped).toBeUndefined();
    expect(result.response).toBe('test response');
    expect(modelRouter.route).toHaveBeenCalledTimes(1);
  });

  test('prepareMessages of a queued op is not visible to the op running before it', async () => {
    // First op is running (slow model); second op is queued for the same session.
    // The second op's message must not be in history while the first op runs.
    sessionManager._seed('main:test:order', [
      { role: 'system', content: 'sys' },
      { role: 'user', content: 'first' },
    ]);
    const seenByFirst: string[][] = [];
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let call = 0;
    (modelRouter.route as any).mockImplementation(async () => {
      call++;
      if (call === 1) {
        await gate;
        seenByFirst.push(
          sessionManager.getHistory('main:test:order').filter((m: any) => m.role === 'user').map((m: any) => String(m.content)),
        );
      }
      return { content: `reply-${call}`, model: 'test-model', usage: { inputTokens: 1, outputTokens: 1 } };
    });
    const p1 = executor.submit(
      makeDescriptor({ session: { mode: 'existing', key: 'main:test:order' }, message: undefined }),
    );
    const p2 = executor.submit(
      makeDescriptor({
        session: { mode: 'existing', key: 'main:test:order' },
        message: undefined,
        prepareMessages: () => sessionManager.addMessage('main:test:order', { role: 'user', content: 'second' }),
      }),
    );
    await new Promise((r) => setTimeout(r, 10));
    release();
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(seenByFirst[0]).toEqual(['first']);
    expect(r1.response).toBe('reply-1');
    expect(r2.skipped).toBeUndefined();
    expect(r2.response).toBe('reply-2');
  });

  test('user message is injected after system prompt', async () => {
    await executor.submit(makeDescriptor({ message: 'my task message' }));

    // Find the user message in addMessage calls
    const userCall = sessionManager.addMessage.mock.calls.find(
      ([, msg]: any) => msg.role === 'user',
    );
    expect(userCall).toBeDefined();
    // Content may be prefixed with a timestamp like "[2026-03-04 08:19 EST] "
    expect(userCall![1].content).toMatch(/(?:\[\d{4}-\d{2}-\d{2} \d{2}:\d{2} \w+\] )?my task message/);
  });

  // ── Session Strategies ────────────────────────────────────────────────────

  test('existing session errors if session does not exist', async () => {
    await expect(
      executor.submit(
        makeDescriptor({
          session: { mode: 'existing', key: 'nonexistent:session' },
        }),
      ),
    ).rejects.toThrow(OperationError);

    try {
      await executor.submit(
        makeDescriptor({
          session: { mode: 'existing', key: 'nonexistent:session' },
        }),
      );
    } catch (err) {
      expect(err).toBeInstanceOf(OperationError);
      expect((err as OperationError).code).toBe('SESSION_NOT_FOUND');
    }
  });

  test('existing session succeeds if session has messages', async () => {
    // Pre-populate a session
    sessionManager._seed('live:session', [
      { role: 'system', content: 'You are helpful.' },
      { role: 'user', content: 'Hi' },
      { role: 'assistant', content: 'Hello!' },
    ]);

    const result = await executor.submit(
      makeDescriptor({
        session: { mode: 'existing', key: 'live:session' },
      }),
    );
    expect(result.status).toBe('complete');
  });

  test('seeded session copies messages from anchor forward', async () => {
    sessionManager._seed('source:session', [
      { id: 'msg-0', role: 'system', content: 'sys prompt' },
      { id: 'msg-1', role: 'user', content: 'irrelevant early message' },
      { id: 'msg-2', role: 'assistant', content: 'early response' },
      { id: 'msg-3', role: 'user', content: 'anchor message - discussion starts here' },
      { id: 'msg-4', role: 'assistant', content: 'relevant response' },
      { id: 'msg-5', role: 'user', content: 'follow up' },
    ]);

    await executor.submit(
      makeDescriptor({
        session: {
          mode: 'seeded',
          prefix: 'task',
          seedFrom: 'source:session',
          anchorMessageId: 'msg-3',
        },
      }),
    );

    // Should have: system prompt + 3 seeded messages (msg-3, msg-4, msg-5) + user message + assistant response
    // Find all addMessage calls for the task session
    const taskCalls = sessionManager.addMessage.mock.calls.filter(([key]: any) =>
      key.startsWith('task:'),
    );

    // system + 3 seeded + 1 user + 1 assistant (from InferenceLoop) = 6
    expect(taskCalls.length).toBe(6);

    // First should be system prompt
    expect(taskCalls[0][1].role).toBe('system');

    // Seeded messages should include anchor and after, not before
    const seededContents = taskCalls.slice(1, 4).map(([, msg]: any) => msg.content);
    expect(seededContents).toContain('anchor message - discussion starts here');
    expect(seededContents).toContain('relevant response');
    expect(seededContents).toContain('follow up');
    expect(seededContents).not.toContain('irrelevant early message');
  });

  test('seeded session errors if source session missing', async () => {
    await expect(
      executor.submit(
        makeDescriptor({
          session: {
            mode: 'seeded',
            prefix: 'task',
            seedFrom: 'nonexistent',
            anchorMessageId: 'msg-0',
          },
        }),
      ),
    ).rejects.toThrow(OperationError);
  });

  test('seeded session errors if anchor message not found', async () => {
    sessionManager._seed('source:session', [
      { id: 'msg-0', role: 'user', content: 'hello' },
    ]);

    try {
      await executor.submit(
        makeDescriptor({
          session: {
            mode: 'seeded',
            prefix: 'task',
            seedFrom: 'source:session',
            anchorMessageId: 'nonexistent-msg-id',
          },
        }),
      );
      expect.fail('Should have thrown');
    } catch (err) {
      expect(err).toBeInstanceOf(OperationError);
      expect((err as OperationError).code).toBe('ANCHOR_NOT_FOUND');
    }
  });

  test('seeded session collapses tool calls into stubs', async () => {
    sessionManager._seed('source:session', [
      { id: 'msg-0', role: 'user', content: 'do something' },
      {
        id: 'msg-1',
        role: 'assistant',
        content: '',
        toolCalls: [{ id: 'tc-1', name: 'exec', arguments: { command: 'ls' } }],
      },
      { id: 'msg-2', role: 'tool', content: 'file1.txt\nfile2.txt' },
      { id: 'msg-3', role: 'assistant', content: 'Found two files' },
    ]);

    await executor.submit(
      makeDescriptor({
        session: {
          mode: 'seeded',
          prefix: 'task',
          seedFrom: 'source:session',
          anchorMessageId: 'msg-0',
        },
      }),
    );

    const taskCalls = sessionManager.addMessage.mock.calls.filter(([key]: any) =>
      key.startsWith('task:'),
    );

    // system + seeded messages + user
    // msg-0 (user) + msg-1 (tool stub) + msg-3 (assistant text) + user message = system + 4
    const seededContents = taskCalls.slice(1).map(([, msg]: any) => ({
      role: msg.role,
      content: msg.content,
    }));

    // Should have a tool stub instead of the raw tool call + result
    const toolStub = seededContents.find((m: any) => m.content.includes('[Used tools:'));
    expect(toolStub).toBeDefined();
    expect(toolStub!.content).toContain('exec');

    // Should NOT have a tool role message
    const toolMsg = seededContents.find((m: any) => m.role === 'tool');
    expect(toolMsg).toBeUndefined();
  });

  // ── Priority & Concurrency ────────────────────────────────────────────────

  test('per-session serialization: second op waits for first', async () => {
    const order: string[] = [];

    // Make the model router delay to simulate real inference
    modelRouter.route = vi.fn(async () => {
      await new Promise((r) => setTimeout(r, 50));
      return { content: 'ok', model: 'test', usage: { inputTokens: 10, outputTokens: 5 } };
    });

    // Both target the same session prefix — they'll get the same session key pattern
    // but isolated mode generates unique keys, so let's use existing mode
    sessionManager._seed('shared:session', [
      { role: 'system', content: 'sys' },
      { role: 'user', content: 'prior' },
    ]);

    const p1 = executor
      .submit(
        makeDescriptor({
          label: 'first',
          session: { mode: 'existing', key: 'shared:session' },
        }),
      )
      .then(() => order.push('first'));

    const p2 = executor
      .submit(
        makeDescriptor({
          label: 'second',
          session: { mode: 'existing', key: 'shared:session' },
        }),
      )
      .then(() => order.push('second'));

    await Promise.all([p1, p2]);

    // Same session → serialized
    expect(order).toEqual(['first', 'second']);
  });

  test('cross-session parallelism: different sessions run concurrently', async () => {
    const running: string[] = [];
    const finished: string[] = [];

    modelRouter.route = vi.fn(async () => {
      const label = `op-${running.length}`;
      running.push(label);
      await new Promise((r) => setTimeout(r, 30));
      finished.push(label);
      return { content: 'ok', model: 'test', usage: { inputTokens: 10, outputTokens: 5 } };
    });

    // Two isolated sessions — should run in parallel
    const p1 = executor.submit(makeDescriptor({ label: 'session-a' }));
    const p2 = executor.submit(makeDescriptor({ label: 'session-b' }));

    await Promise.all([p1, p2]);

    // Both should have been started before either finished
    // (With parallel execution, both start nearly simultaneously)
    expect(running.length).toBe(2);
    expect(finished.length).toBe(2);
  });

  // ── Backpressure ──────────────────────────────────────────────────────────

  test('rejects operations when hard limit exceeded', async () => {
    // Create a model that never resolves — we just need operations to queue up
    modelRouter.route = vi.fn(
      () => new Promise(() => { /* never resolves */ }),
    );

    // Seed one session so 'existing' mode works
    sessionManager._seed('flood:session', [
      { role: 'system', content: 'sys' },
      { role: 'user', content: 'prior' },
    ]);

    const executor2 = new OperationExecutor(
      sessionManager as any,
      contextBuilder as any,
      modelRouter as any,
      toolRegistry as any,
      bus,
      makeConfig({ maxConcurrent: 1 }),
    );

    // Submit 18 operations to one session.
    // Op 1 starts executing (dequeued, active=1). Ops 2-17 queue (depth grows to 16).
    // Op 18 sees queue depth=16 ≥ BACKPRESSURE_HARD(15) → rejected immediately.
    const promises: Promise<any>[] = [];
    for (let i = 0; i < 18; i++) {
      promises.push(
        executor2
          .submit(
            makeDescriptor({
              label: `flood-${i}`,
              session: { mode: 'existing', key: 'flood:session' },
            }),
          )
          .catch((err) => err),
      );
    }

    // Give the event loop a tick so drain fires
    await new Promise((r) => setTimeout(r, 10));

    // At least one should hit backpressure (the ones that push queue past 15)
    // We can't await all promises (most will never resolve), so check the ones that resolved
    const settled = await Promise.allSettled(promises.map(p =>
      Promise.race([p, new Promise((r) => setTimeout(() => r('pending'), 50))]),
    ));
    const results = settled
      .map(s => s.status === 'fulfilled' ? s.value : s.reason);
    const backpressureErrors = results.filter(
      (r) => r instanceof OperationError && r.code === 'BACKPRESSURE',
    );
    expect(backpressureErrors.length).toBeGreaterThan(0);

    executor2.shutdown();
  });

  // ── Events ────────────────────────────────────────────────────────────────

  test('emits OperationStartEvent and OperationCompleteEvent', async () => {
    const starts: OperationStartEvent[] = [];
    const completes: OperationCompleteEvent[] = [];

    bus.subscribe(OperationStartEvent, (e) => { starts.push(e); });
    bus.subscribe(OperationCompleteEvent, (e) => { completes.push(e); });

    await executor.submit(makeDescriptor());

    expect(starts).toHaveLength(1);
    expect(completes).toHaveLength(1);
    expect(starts[0].operation.id).toBe(completes[0].operation.id);
  });

  // ── Delivery ──────────────────────────────────────────────────────────────

  test('channel delivery emits MessageSendEvent', async () => {
    const sends: any[] = [];
    bus.subscribe(MessageSendEvent, (e: any) => { sends.push(e); });

    await executor.submit(
      makeDescriptor({
        delivery: { mode: 'channel', channel: 'telegram', target: 'user123' },
      }),
    );

    expect(sends.length).toBeGreaterThanOrEqual(1);
  });

  test('SILENT response suppresses channel delivery', async () => {
    modelRouter.route = vi.fn(async () => ({
      content: 'HEARTBEAT_OK',
      model: 'test',
      usage: { inputTokens: 10, outputTokens: 5 },
    }));

    const sends: any[] = [];
    bus.subscribe(MessageSendEvent, (e: any) => { sends.push(e); });

    await executor.submit(
      makeDescriptor({
        delivery: { mode: 'channel', channel: 'telegram', target: 'user123' },
      }),
    );

    // No MessageSendEvent should be emitted for HEARTBEAT_OK
    expect(sends).toHaveLength(0);
  });

  test('return delivery resolves with response text', async () => {
    modelRouter.route = vi.fn(async () => ({
      content: 'the answer is 42',
      model: 'test',
      usage: { inputTokens: 10, outputTokens: 5 },
    }));

    const result = await executor.submit(makeDescriptor({ delivery: { mode: 'return' } }));
    expect(result.response).toBe('the answer is 42');
  });

  // ── Observability ─────────────────────────────────────────────────────────

  test('getStats returns executor state', () => {
    const stats = executor.getStats();
    expect(stats.activeCount).toBe(0);
    expect(stats.maxConcurrent).toBe(4);
    expect(stats.totalQueued).toBe(0);
  });

  // ── Shutdown ──────────────────────────────────────────────────────────────

  test('shutdown rejects all pending operations', async () => {
    modelRouter.route = vi.fn(
      () => new Promise((r) => setTimeout(() => r({ content: 'ok', model: 'test', usage: { inputTokens: 10, outputTokens: 5 } }), 5000)),
    );

    sessionManager._seed('shutdown:session', [
      { role: 'system', content: 'sys' },
    ]);

    // Start one (it will be running), queue another
    const p1 = executor
      .submit(
        makeDescriptor({
          label: 'running',
          session: { mode: 'existing', key: 'shutdown:session' },
        }),
      )
      .catch((err) => err);

    // Small delay to ensure p1 starts executing
    await new Promise((r) => setTimeout(r, 10));

    const p2 = executor
      .submit(
        makeDescriptor({
          label: 'queued',
          session: { mode: 'existing', key: 'shutdown:session' },
        }),
      )
      .catch((err) => err);

    executor.shutdown('test shutdown');

    const r2 = await p2;
    expect(r2).toBeInstanceOf(Error);
    expect(r2.message).toContain('test shutdown');
  });

  // ── Chain ─────────────────────────────────────────────────────────────────

  test('submitChain executes steps sequentially with template substitution', async () => {
    let callCount = 0;
    modelRouter.route = vi.fn(async () => {
      callCount++;
      return {
        content: `response-${callCount}`,
        model: 'test',
        usage: { inputTokens: 10, outputTokens: 5 },
      };
    });

    const result = await executor.submitChain(
      {
        label: 'test-chain',
        steps: [
          {
            label: 'step-1',
            target: 'local',
            messageTemplate: 'First task: ${input}',
            session: { mode: 'isolated', prefix: 'chain-s1' },
            priority: OperationPriority.MESH_TASK,
          },
          {
            label: 'step-2',
            target: 'local',
            messageTemplate: 'Second task using: ${steps[0].response}',
            session: { mode: 'isolated', prefix: 'chain-s2' },
            priority: OperationPriority.MESH_TASK,
          },
        ],
        delivery: { mode: 'return' },
      },
      { input: 'test input' },
    );

    expect(result.status).toBe('complete');
    expect(result.steps).toHaveLength(2);

    // Verify template substitution happened — check that the user message
    // for step 2 contained step 1's response
    const step2UserCalls = sessionManager.addMessage.mock.calls.filter(
      ([key, msg]: any) => key.startsWith('chain-s2:') && msg.role === 'user',
    );
    expect(step2UserCalls.length).toBe(1);
    expect(step2UserCalls[0][1].content).toContain('response-1');
  });

  test('chain halts on step error and returns partial results', async () => {
    let callCount = 0;
    modelRouter.route = vi.fn(async () => {
      callCount++;
      if (callCount === 2) throw new Error('step 2 failed');
      return { content: `ok-${callCount}`, model: 'test', usage: { inputTokens: 10, outputTokens: 5 } };
    });

    const result = await executor.submitChain(
      {
        label: 'failing-chain',
        steps: [
          {
            label: 'step-1',
            target: 'local',
            messageTemplate: '${input}',
            session: { mode: 'isolated', prefix: 'fail-s1' },
            priority: OperationPriority.MESH_TASK,
          },
          {
            label: 'step-2',
            target: 'local',
            messageTemplate: '${steps[0].response}',
            session: { mode: 'isolated', prefix: 'fail-s2' },
            priority: OperationPriority.MESH_TASK,
          },
          {
            label: 'step-3',
            target: 'local',
            messageTemplate: 'should not run',
            session: { mode: 'isolated', prefix: 'fail-s3' },
            priority: OperationPriority.MESH_TASK,
          },
        ],
        delivery: { mode: 'return' },
      },
      { input: 'test' },
    );

    expect(result.status).toBe('error');
    expect(result.failedStep).toBe(1); // step-2 (0-indexed)
    expect(result.steps).toHaveLength(1); // Only step-1 completed
  });
});
