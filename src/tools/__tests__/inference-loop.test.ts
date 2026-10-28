/**
 * src/tools/__tests__/inference-loop.test.ts
 *
 * Tests for InferenceLoop using mocked ModelRouter and SessionManager.
 *
 * Test scenarios:
 * - Simple response (no tool calls) → returns content
 * - Single tool call → execute → resubmit → final response
 * - Multiple tool calls in one response → all executed before resubmit
 * - Max iterations prevents infinite loop
 * - ToolCallEvent / ToolResultEvent emitted correctly
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { InferenceLoop, IterationLimitError, EmptyResponseError } from '../inference-loop.js';
import { ToolRegistry } from '../registry.js';
import { EventBus, ToolCallEvent, ToolResultEvent, InferenceChunkEvent } from '../../core/index.js';
import type { ToolContext, ToolDefinition } from '../types.js';
import type { SessionManager } from '../../sessions/index.js';
import type { ModelRouter } from '../../providers/index.js';
import type { InferenceResult, InferenceChunk } from '../../providers/index.js';
import type { SessionMessage } from '../../sessions/index.js';

// ─── Mock Factories ───────────────────────────────────────────────────────────

type MockSessionManager = {
  getHistory: ReturnType<typeof vi.fn>;
  addMessage: ReturnType<typeof vi.fn>;
  updateTokenUsage: ReturnType<typeof vi.fn>;
  stripProcessedImages: ReturnType<typeof vi.fn>;
};

function makeMockSessionManager(
  history: SessionMessage[] = [],
): MockSessionManager {
  const manager: MockSessionManager = {
    getHistory: vi.fn(() => [...history]),
    addMessage: vi.fn((key: string, msg: Partial<SessionMessage>) => {
      const full: SessionMessage = {
        id: crypto.randomUUID(),
        timestamp: Date.now(),
        tokenEstimate: 10,
        role: 'user',
        content: '',
        ...msg,
      };
      history.push(full);
      return full;
    }),
    updateTokenUsage: vi.fn(),
    stripProcessedImages: vi.fn(() => 0),
  };
  return manager;
}

type MockModelRouter = {
  route: ReturnType<typeof vi.fn>;
  routeStream?: ReturnType<typeof vi.fn>;
};

function makeInferenceResult(overrides?: Partial<InferenceResult>): InferenceResult {
  return {
    content: 'Hello world',
    toolCalls: undefined,
    usage: { inputTokens: 10, outputTokens: 5 },
    model: 'test-model',
    stopReason: 'end',
    ...overrides,
  };
}

function makeMockRouter(responses: InferenceResult[]): MockModelRouter {
  let call = 0;
  return {
    route: vi.fn(() => {
      const resp = responses[call] ?? responses[responses.length - 1]!;
      call++;
      return Promise.resolve(resp);
    }),
  };
}

function makeSimpleToolDef(
  name: string,
  returnData: unknown = { done: true },
): ToolDefinition {
  return {
    name,
    description: `Mock tool: ${name}`,
    parameters: { type: 'object', required: [] },
    handler: vi.fn(async () => ({ status: 'success' as const, data: returnData })),
  };
}

function makeContext(bus: EventBus): ToolContext {
  return {
    sessionKey: 'test-session',
    workspaceDir: '/tmp',
    bus,
  };
}

// ─── Tests ────────────────────────────────────────────────────────────────────

describe('InferenceLoop', () => {
  let loop: InferenceLoop;
  let bus: EventBus;

  beforeEach(() => {
    loop = new InferenceLoop();
    bus = new EventBus();
  });

  // ── No tool calls ──────────────────────────────────────────────────────────

  it('returns final content when model makes no tool calls', async () => {
    const sessionManager = makeMockSessionManager();
    const router = makeMockRouter([makeInferenceResult({ content: 'Done!', toolCalls: undefined })]);
    const registry = new ToolRegistry();
    const ctx = makeContext(bus);

    const result = await loop.run(
      'test-session',
      'test-model',
      sessionManager as unknown as SessionManager,
      router as unknown as ModelRouter,
      registry,
      ctx,
    );

    expect(result).toBe('Done!');
    expect(router.route).toHaveBeenCalledTimes(1);
  });

  it('calls updateTokenUsage with real input token count from provider', async () => {
    const sessionManager = makeMockSessionManager();
    const router = makeMockRouter([
      makeInferenceResult({
        content: 'Done!',
        toolCalls: undefined,
        usage: { inputTokens: 150000, outputTokens: 500 },
      }),
    ]);
    const registry = new ToolRegistry();
    const ctx = makeContext(bus);

    await loop.run(
      'test-session',
      'test-model',
      sessionManager as unknown as SessionManager,
      router as unknown as ModelRouter,
      registry,
      ctx,
    );

    expect(sessionManager.updateTokenUsage).toHaveBeenCalledWith('test-session', 150000);
  });

  it('sums inputTokens + cacheReadTokens + cacheCreationTokens for real total', async () => {
    const sessionManager = makeMockSessionManager();
    const router = makeMockRouter([
      makeInferenceResult({
        content: 'Done!',
        toolCalls: undefined,
        usage: {
          inputTokens: 1,
          outputTokens: 200,
          cacheReadTokens: 100000,
          cacheCreationTokens: 5000,
        },
      }),
    ]);
    const registry = new ToolRegistry();
    const ctx = makeContext(bus);

    await loop.run(
      'test-session',
      'test-model',
      sessionManager as unknown as SessionManager,
      router as unknown as ModelRouter,
      registry,
      ctx,
    );

    // Should be 1 + 100000 + 5000 = 105001
    expect(sessionManager.updateTokenUsage).toHaveBeenCalledWith('test-session', 105001);
  });

  it('skips updateTokenUsage when all token counts are 0 (streaming fallback)', async () => {
    const sessionManager = makeMockSessionManager();
    const router = makeMockRouter([
      makeInferenceResult({
        content: 'Done!',
        toolCalls: undefined,
        usage: { inputTokens: 0, outputTokens: 50 },
      }),
    ]);
    const registry = new ToolRegistry();
    const ctx = makeContext(bus);

    await loop.run(
      'test-session',
      'test-model',
      sessionManager as unknown as SessionManager,
      router as unknown as ModelRouter,
      registry,
      ctx,
    );

    expect(sessionManager.updateTokenUsage).not.toHaveBeenCalled();
  });

  it('passes messages and tool schemas to the model', async () => {
    const history: SessionMessage[] = [
      {
        id: '1',
        role: 'user',
        content: 'Hello',
        timestamp: 0,
        tokenEstimate: 5,
      },
    ];
    const sessionManager = makeMockSessionManager(history);
    const router = makeMockRouter([makeInferenceResult()]);
    const registry = new ToolRegistry();
    registry.register(makeSimpleToolDef('mytool'));
    const ctx = makeContext(bus);

    await loop.run(
      'test-session',
      'test-model',
      sessionManager as unknown as SessionManager,
      router as unknown as ModelRouter,
      registry,
      ctx,
    );

    const callArgs = router.route.mock.calls[0]![0];
    expect(callArgs.messages).toHaveLength(1);
    expect(callArgs.messages[0].role).toBe('user');
    expect(callArgs.tools).toHaveLength(1);
    expect(callArgs.tools[0].name).toBe('mytool');
  });

  // ── Single tool call ───────────────────────────────────────────────────────

  it('executes a single tool call and resubmits', async () => {
    const toolDef = makeSimpleToolDef('get_time', { time: '12:00' });
    const registry = new ToolRegistry();
    registry.register(toolDef);

    const sessionManager = makeMockSessionManager();
    const router = makeMockRouter([
      // First: model calls a tool
      makeInferenceResult({
        content: '',
        stopReason: 'tool_use',
        toolCalls: [{ id: 'tc-1', name: 'get_time', arguments: {} }],
      }),
      // Second: model gives final answer after seeing tool result
      makeInferenceResult({ content: 'The time is 12:00', toolCalls: undefined }),
    ]);
    const ctx = makeContext(bus);

    const result = await loop.run(
      'test-session',
      'test-model',
      sessionManager as unknown as SessionManager,
      router as unknown as ModelRouter,
      registry,
      ctx,
    );

    expect(result).toBe('The time is 12:00');
    expect(router.route).toHaveBeenCalledTimes(2);
    expect(toolDef.handler).toHaveBeenCalledTimes(1);
  });

  it('nudges and continues when the model ends empty right after tool use', async () => {
    const toolDef = makeSimpleToolDef('get_time', { time: '12:00' });
    const registry = new ToolRegistry();
    registry.register(toolDef);
    const history: SessionMessage[] = [];
    const sessionManager = makeMockSessionManager(history);
    const router = makeMockRouter([
      makeInferenceResult({ content: '', stopReason: 'tool_use', toolCalls: [{ id: 'tc-1', name: 'get_time', arguments: {} }] }),
      makeInferenceResult({ content: '', toolCalls: undefined }),
      makeInferenceResult({ content: 'Real answer', toolCalls: undefined }),
    ]);
    const result = await loop.run('test-session', 'test-model', sessionManager as unknown as SessionManager,
      router as unknown as ModelRouter, registry, makeContext(bus));
    expect(result).toBe('Real answer');
    expect(router.route).toHaveBeenCalledTimes(3);
    expect(history.some((m) => m.role === 'user' && String(m.content).includes('last reply was empty'))).toBe(true);
  });

  it('gives up nudging after the bound and throws EmptyResponseError', async () => {
    const toolDef = makeSimpleToolDef('get_time', { time: '12:00' });
    const registry = new ToolRegistry();
    registry.register(toolDef);
    const sessionManager = makeMockSessionManager();
    const router = makeMockRouter([
      makeInferenceResult({ content: '', stopReason: 'tool_use', toolCalls: [{ id: 'tc-1', name: 'get_time', arguments: {} }] }),
      makeInferenceResult({ content: '', toolCalls: undefined }),
      makeInferenceResult({ content: '', toolCalls: undefined }),
      makeInferenceResult({ content: '', toolCalls: undefined }),
    ]);
    await expect(loop.run('test-session', 'test-model', sessionManager as unknown as SessionManager,
      router as unknown as ModelRouter, registry, makeContext(bus))).rejects.toBeInstanceOf(EmptyResponseError);
    expect(router.route).toHaveBeenCalledTimes(4);
  });

  it('nudges with a max_tokens-specific message when an empty reply was truncated', async () => {
    const toolDef = makeSimpleToolDef('get_time', { time: '12:00' });
    const registry = new ToolRegistry();
    registry.register(toolDef);
    const history: SessionMessage[] = [];
    const sessionManager = makeMockSessionManager(history);
    const router = makeMockRouter([
      makeInferenceResult({ content: '', stopReason: 'tool_use', toolCalls: [{ id: 'tc-1', name: 'get_time', arguments: {} }] }),
      makeInferenceResult({ content: '', stopReason: 'max_tokens', toolCalls: undefined }),
      makeInferenceResult({ content: '', stopReason: 'max_tokens', toolCalls: undefined }),
      makeInferenceResult({ content: '', stopReason: 'max_tokens', toolCalls: undefined }),
      makeInferenceResult({ content: 'Done', toolCalls: undefined }),
    ]);
    const result = await loop.run('test-session', 'test-model', sessionManager as unknown as SessionManager,
      router as unknown as ModelRouter, registry, makeContext(bus));
    expect(result).toBe('Done');
    expect(router.route).toHaveBeenCalledTimes(5);
    expect(history.filter((m) => m.role === 'user' && String(m.content).includes('output-token limit')).length).toBe(3);
    expect(history.some((m) => m.role === 'user' && String(m.content).includes('last reply was empty'))).toBe(false);
  });

  it('bounds max_tokens nudges, then falls through to the plain empty nudges', async () => {
    const toolDef = makeSimpleToolDef('get_time', { time: '12:00' });
    const registry = new ToolRegistry();
    registry.register(toolDef);
    const sessionManager = makeMockSessionManager();
    const empties = Array.from({ length: 10 }, () =>
      makeInferenceResult({ content: '', stopReason: 'max_tokens', toolCalls: undefined }));
    const router = makeMockRouter([
      makeInferenceResult({ content: '', stopReason: 'tool_use', toolCalls: [{ id: 'tc-1', name: 'get_time', arguments: {} }] }),
      ...empties,
    ]);
    await expect(loop.run('test-session', 'test-model', sessionManager as unknown as SessionManager,
      router as unknown as ModelRouter, registry, makeContext(bus))).rejects.toBeInstanceOf(EmptyResponseError);
    // 1 tool turn + 4 max_tokens nudges + 2 plain nudges + final empty → throw
    expect(router.route).toHaveBeenCalledTimes(8);
  });

  it('nudges an empty reply on the first iteration too', async () => {
    const history: SessionMessage[] = [];
    const sessionManager = makeMockSessionManager(history);
    const router = makeMockRouter([
      makeInferenceResult({ content: '', toolCalls: undefined }),
      makeInferenceResult({ content: 'hi', toolCalls: undefined }),
    ]);
    const result = await loop.run('test-session', 'test-model', sessionManager as unknown as SessionManager,
      router as unknown as ModelRouter, new ToolRegistry(), makeContext(bus));
    expect(result).toBe('hi');
    expect(router.route).toHaveBeenCalledTimes(2);
  });

  it('does not persist empty assistant turns', async () => {
    const history: SessionMessage[] = [];
    const sessionManager = makeMockSessionManager(history);
    const router = makeMockRouter([
      makeInferenceResult({ content: '', toolCalls: undefined }),
      makeInferenceResult({ content: 'hi', toolCalls: undefined }),
    ]);
    await loop.run('test-session', 'test-model', sessionManager as unknown as SessionManager,
      router as unknown as ModelRouter, new ToolRegistry(), makeContext(bus));
    const assistants = history.filter((m) => m.role === 'assistant');
    expect(assistants.length).toBe(1);
    expect(assistants[0]!.content).toBe('hi');
  });

  it('throws immediately on a refusal without nudging or persisting', async () => {
    const history: SessionMessage[] = [];
    const sessionManager = makeMockSessionManager(history);
    const router = makeMockRouter([
      makeInferenceResult({ content: '', stopReason: 'refusal' as any, toolCalls: undefined }),
      makeInferenceResult({ content: 'should not be reached', toolCalls: undefined }),
    ]);
    const err = await loop.run('test-session', 'test-model', sessionManager as unknown as SessionManager,
      router as unknown as ModelRouter, new ToolRegistry(), makeContext(bus)).catch((e) => e);
    expect(err).toBeInstanceOf(EmptyResponseError);
    expect(err.stopReason).toBe('refusal');
    expect(router.route).toHaveBeenCalledTimes(1);
    expect(history.filter((m) => m.role === 'assistant').length).toBe(0);
  });

  // ── Multiple tool calls ────────────────────────────────────────────────────

  it('executes all tool calls from a single response before resubmitting', async () => {
    const toolA = makeSimpleToolDef('tool_a', { a: 1 });
    const toolB = makeSimpleToolDef('tool_b', { b: 2 });
    const registry = new ToolRegistry();
    registry.register(toolA);
    registry.register(toolB);

    const sessionManager = makeMockSessionManager();
    const router = makeMockRouter([
      makeInferenceResult({
        content: '',
        stopReason: 'tool_use',
        toolCalls: [
          { id: 'tc-a', name: 'tool_a', arguments: {} },
          { id: 'tc-b', name: 'tool_b', arguments: {} },
        ],
      }),
      makeInferenceResult({ content: 'Got both results', toolCalls: undefined }),
    ]);
    const ctx = makeContext(bus);

    const result = await loop.run(
      'test-session',
      'test-model',
      sessionManager as unknown as SessionManager,
      router as unknown as ModelRouter,
      registry,
      ctx,
    );

    expect(result).toBe('Got both results');
    expect(router.route).toHaveBeenCalledTimes(2);
    expect(toolA.handler).toHaveBeenCalledTimes(1);
    expect(toolB.handler).toHaveBeenCalledTimes(1);
  });

  // ── Max iterations ─────────────────────────────────────────────────────────

  it('stops after max iterations and returns last assistant content', async () => {
    const toolDef = makeSimpleToolDef('infinite', { status: 'ok' });
    const registry = new ToolRegistry();
    registry.register(toolDef);

    // Always returns a tool call — never terminates naturally
    const alwaysCallsTool = makeInferenceResult({
      content: 'thinking...',
      stopReason: 'tool_use',
      toolCalls: [{ id: 'tc-x', name: 'infinite', arguments: {} }],
    });

    const sessionManager = makeMockSessionManager();
    const router = makeMockRouter([alwaysCallsTool]);
    const ctx = makeContext(bus);

    // Suppress warning log
    vi.spyOn(console, 'warn').mockImplementation(() => {});

    await expect(loop.run(
      'test-session',
      'test-model',
      sessionManager as unknown as SessionManager,
      router as unknown as ModelRouter,
      registry,
      ctx,
      3, // low max for test speed
    )).rejects.toThrow(IterationLimitError);

    expect(router.route).toHaveBeenCalledTimes(3);
  });

  // ── Events emitted ────────────────────────────────────────────────────────

  it('emits ToolCallEvent and ToolResultEvent for each tool call', async () => {
    const toolDef = makeSimpleToolDef('ping', { pong: true });
    const registry = new ToolRegistry();
    registry.register(toolDef);

    const sessionManager = makeMockSessionManager();
    const router = makeMockRouter([
      makeInferenceResult({
        content: '',
        stopReason: 'tool_use',
        toolCalls: [{ id: 'tc-ping', name: 'ping', arguments: { x: 1 } }],
      }),
      makeInferenceResult({ content: 'pong received' }),
    ]);

    const callEvents: ToolCallEvent[] = [];
    const resultEvents: ToolResultEvent[] = [];

    bus.subscribe(ToolCallEvent, (e) => { callEvents.push(e); });
    bus.subscribe(ToolResultEvent, (e) => { resultEvents.push(e); });

    const ctx = makeContext(bus);

    await loop.run(
      'test-session',
      'test-model',
      sessionManager as unknown as SessionManager,
      router as unknown as ModelRouter,
      registry,
      ctx,
    );

    expect(callEvents).toHaveLength(1);
    expect(callEvents[0]!.tool).toBe('ping');
    expect(callEvents[0]!.params).toEqual({ x: 1 });

    expect(resultEvents).toHaveLength(1);
    expect(resultEvents[0]!.tool).toBe('ping');
    expect(resultEvents[0]!.error).toBeUndefined();
  });

  it('emits ToolResultEvent with error field when tool fails', async () => {
    const registry = new ToolRegistry();
    registry.register({
      name: 'bad_tool',
      description: 'fails',
      parameters: { type: 'object', required: [] },
      handler: async () => ({ status: 'error' as const, error: 'something broke' }),
    });

    const sessionManager = makeMockSessionManager();
    const router = makeMockRouter([
      makeInferenceResult({
        content: '',
        stopReason: 'tool_use',
        toolCalls: [{ id: 'tc-bad', name: 'bad_tool', arguments: {} }],
      }),
      makeInferenceResult({ content: 'handled error' }),
    ]);

    const resultEvents: ToolResultEvent[] = [];
    bus.subscribe(ToolResultEvent, (e) => { resultEvents.push(e); });

    const ctx = makeContext(bus);
    await loop.run(
      'test-session',
      'test-model',
      sessionManager as unknown as SessionManager,
      router as unknown as ModelRouter,
      registry,
      ctx,
    );

    expect(resultEvents[0]!.error).toBe('something broke');
  });

  // ── Session history used on re-submission ──────────────────────────────────

  it('re-reads session history on each iteration (includes tool results)', async () => {
    const toolDef = makeSimpleToolDef('check', { value: 'checked' });
    const registry = new ToolRegistry();
    registry.register(toolDef);

    const sessionManager = makeMockSessionManager();
    const router = makeMockRouter([
      makeInferenceResult({
        content: 'calling tool',
        stopReason: 'tool_use',
        toolCalls: [{ id: 'tc-c', name: 'check', arguments: {} }],
      }),
      makeInferenceResult({ content: 'final' }),
    ]);
    const ctx = makeContext(bus);

    await loop.run(
      'test-session',
      'test-model',
      sessionManager as unknown as SessionManager,
      router as unknown as ModelRouter,
      registry,
      ctx,
    );

    // getHistory called once per iteration (2 iterations)
    expect(sessionManager.getHistory).toHaveBeenCalledTimes(2);
    // addMessage called: once for assistant + once for tool result per iteration
    expect(sessionManager.addMessage).toHaveBeenCalledTimes(3);
  });
});

// ─── Streaming tests ──────────────────────────────────────────────────────────

/** Build a mock router whose routeStream() yields the provided chunks */
function makeStreamMockRouter(
  chunks: InferenceChunk[],
  fallbackRoute?: InferenceResult,
): MockModelRouter {
  return {
    route: vi.fn(() =>
      Promise.resolve(
        fallbackRoute ??
          makeInferenceResult({ content: 'non-stream fallback', toolCalls: undefined }),
      ),
    ),
    routeStream: vi.fn(async function* () {
      for (const chunk of chunks) {
        yield chunk;
      }
    }),
  };
}

describe('InferenceLoop streaming', () => {
  let loop: InferenceLoop;
  let bus: EventBus;

  beforeEach(() => {
    loop = new InferenceLoop();
    bus = new EventBus();
  });

  it('emits InferenceChunkEvent for each text delta when streaming=true', async () => {
    const chunks: InferenceChunk[] = [
      { delta: 'Hello', done: false },
      { delta: ', world', done: false },
      { delta: '!', done: false },
      { delta: '', done: true },
    ];
    const router = makeStreamMockRouter(chunks);
    const sessionManager = makeMockSessionManager();
    const registry = new ToolRegistry();
    const ctx = makeContext(bus);

    const chunkEvents: InferenceChunkEvent[] = [];
    bus.subscribe(InferenceChunkEvent, (e) => { chunkEvents.push(e); });

    const result = await loop.run(
      'test-session',
      'test-model',
      sessionManager as unknown as SessionManager,
      router as unknown as ModelRouter,
      registry,
      ctx,
      25,
      true, // streaming
    );

    // Text should be accumulated correctly
    expect(result).toBe('Hello, world!');

    // Three text chunks → three InferenceChunkEvents
    expect(chunkEvents).toHaveLength(3);
    expect(chunkEvents[0]!.delta).toBe('Hello');
    expect(chunkEvents[1]!.delta).toBe(', world');
    expect(chunkEvents[2]!.delta).toBe('!');

    // routeStream should have been called, not route
    expect(router.routeStream).toHaveBeenCalledTimes(1);
    expect(router.route).not.toHaveBeenCalled();
  });

  it('does NOT emit InferenceChunkEvent when streaming=false (default)', async () => {
    const router = makeMockRouter([makeInferenceResult({ content: 'sync answer' })]);
    const sessionManager = makeMockSessionManager();
    const registry = new ToolRegistry();
    const ctx = makeContext(bus);

    const chunkEvents: InferenceChunkEvent[] = [];
    bus.subscribe(InferenceChunkEvent, (e) => { chunkEvents.push(e); });

    await loop.run(
      'test-session',
      'test-model',
      sessionManager as unknown as SessionManager,
      router as unknown as ModelRouter,
      registry,
      ctx,
      25,
      false, // non-streaming
    );

    expect(chunkEvents).toHaveLength(0);
    expect(router.route).toHaveBeenCalledTimes(1);
  });

  it('accumulates tool calls from stream and handles them correctly', async () => {
    const toolDef = makeSimpleToolDef('ping', { pong: true });
    const registry = new ToolRegistry();
    registry.register(toolDef);

    // Iteration 0 (streaming): yields a complete tool call
    const streamChunks: InferenceChunk[] = [
      {
        delta: '',
        done: false,
        toolCall: { id: 'tc-stream-1', name: 'ping', arguments: {} },
      },
      { delta: '', done: true },
    ];

    const finalAnswer = makeInferenceResult({
      content: 'pong received',
      toolCalls: undefined,
    });

    const router = makeStreamMockRouter(streamChunks, finalAnswer);
    const sessionManager = makeMockSessionManager();
    const ctx = makeContext(bus);

    const result = await loop.run(
      'test-session',
      'test-model',
      sessionManager as unknown as SessionManager,
      router as unknown as ModelRouter,
      registry,
      ctx,
      25,
      true, // streaming
    );

    // Tool should have been executed
    expect(toolDef.handler).toHaveBeenCalledTimes(1);

    // routeStream called for iter 0, route called for iter 1 (tool resubmission)
    expect(router.routeStream).toHaveBeenCalledTimes(1);
    expect(router.route).toHaveBeenCalledTimes(1);

    // Final answer from non-streaming iter 1
    expect(result).toBe('pong received');
  });

  it('passes session key to InferenceChunkEvent', async () => {
    const chunks: InferenceChunk[] = [
      { delta: 'chunk', done: false },
      { delta: '', done: true },
    ];
    const router = makeStreamMockRouter(chunks);
    const sessionManager = makeMockSessionManager();
    const registry = new ToolRegistry();
    const ctx: ToolContext = { ...makeContext(bus), sessionKey: 'my-session' };

    const chunkEvents: InferenceChunkEvent[] = [];
    bus.subscribe(InferenceChunkEvent, (e) => { chunkEvents.push(e); });

    await loop.run('my-session', 'test-model', sessionManager as unknown as SessionManager, router as unknown as ModelRouter, registry, ctx, 25, true);

    expect(chunkEvents[0]!.sessionKey).toBe('my-session');
  });

  // ── Context ceiling — forced summary ─────────────────────────────────────

  it('forces a progress summary when context ceiling is exceeded mid-loop', async () => {
    // Simulate: model calls a tool, token usage exceeds ceiling, model forced to summarize
    const toolCallResult = makeInferenceResult({
      content: '',
      toolCalls: [{ id: 'tc-1', name: 'do_thing', arguments: {} }],
      usage: { inputTokens: 85000, outputTokens: 50 }, // 85K tokens — over 80K ceiling
      stopReason: 'tool_use',
    });
    const summaryResult = makeInferenceResult({
      content: 'Summary: I called do_thing and got results. Remaining: need to verify.',
      toolCalls: undefined,
      usage: { inputTokens: 90000, outputTokens: 100 },
      stopReason: 'end',
    });

    const router = makeMockRouter([toolCallResult, summaryResult]);
    const tool = makeSimpleToolDef('do_thing', { result: 'ok' });
    const registry = new ToolRegistry();
    registry.register(tool);
    const ctx = makeContext(bus);

    // Mock session manager with getTokenBudget that returns over-ceiling value
    // after the first tool result is persisted
    let addMessageCallCount = 0;
    const history: SessionMessage[] = [];
    const sessionManager = {
      getHistory: vi.fn(() => [...history]),
      addMessage: vi.fn((key: string, msg: Partial<SessionMessage>) => {
        const full: SessionMessage = {
          id: crypto.randomUUID(),
          timestamp: Date.now(),
          tokenEstimate: 10,
          role: 'user' as const,
          content: '',
          ...msg,
        };
        history.push(full);
        addMessageCallCount++;
        return full;
      }),
      updateTokenUsage: vi.fn(),
      stripProcessedImages: vi.fn(() => 0),
      getTokenBudget: vi.fn(() => ({
        used: 85000, // Always reports 85K — over the 80K ceiling
        limit: 100000,
        remaining: 15000,
      })),
    };

    const result = await loop.run(
      'test-session',
      'test-model',
      sessionManager as unknown as SessionManager,
      router as unknown as ModelRouter,
      registry,
      ctx,
      25,     // maxIterations
      false,  // streaming
      undefined, // isCancelled
      undefined, // systemPromptTiers
      undefined, // onProgress
      { ceiling: 80000 },  // contextCeiling — 80K threshold
    );

    // The result should be the forced summary, not another tool call
    expect(result).toBe('Summary: I called do_thing and got results. Remaining: need to verify.');

    // Router should have been called exactly twice: once for tool call, once for summary
    expect(router.route).toHaveBeenCalledTimes(2);

    // The second call should have no tools (no memory tools in registry → empty ceiling registry)
    const secondCall = router.route.mock.calls[1]![0];
    expect(secondCall.tools).toBeUndefined();

    // Should have added a system instruction forcing summarization
    const addedMessages = sessionManager.addMessage.mock.calls.map((c: any[]) => c[1]);
    const ceilingSysMsg = addedMessages.find(
      (m: any) => m.role === 'user' && typeof m.content === 'string' && m.content.includes('Context window approaching limit'),
    );
    expect(ceilingSysMsg).toBeDefined();
  });

  it('does not force summary when context ceiling is not exceeded', async () => {
    // Model calls tool, but token usage is under ceiling — should continue normally
    const toolCallResult = makeInferenceResult({
      content: '',
      toolCalls: [{ id: 'tc-1', name: 'do_thing', arguments: {} }],
      usage: { inputTokens: 50000, outputTokens: 50 },
      stopReason: 'tool_use',
    });
    const finalResult = makeInferenceResult({
      content: 'Final answer after tool use.',
      toolCalls: undefined,
      stopReason: 'end',
    });

    const router = makeMockRouter([toolCallResult, finalResult]);
    const tool = makeSimpleToolDef('do_thing', { result: 'ok' });
    const registry = new ToolRegistry();
    registry.register(tool);
    const ctx = makeContext(bus);

    const sessionManager = makeMockSessionManager();
    // Add getTokenBudget to the mock — reports under ceiling
    (sessionManager as any).getTokenBudget = vi.fn(() => ({
      used: 50000,
      limit: 100000,
      remaining: 50000,
    }));

    const result = await loop.run(
      'test-session',
      'test-model',
      sessionManager as unknown as SessionManager,
      router as unknown as ModelRouter,
      registry,
      ctx,
      25,
      false,
      undefined,
      undefined,
      undefined,
      { ceiling: 80000 }, // ceiling at 80K — usage is only 50K, should NOT trigger
    );

    // Should get the normal final answer, not a forced summary
    expect(result).toBe('Final answer after tool use.');
    // Router called twice: tool call + final answer (normal flow)
    expect(router.route).toHaveBeenCalledTimes(2);
  });

  it('skips ceiling check when contextCeiling is not provided', async () => {
    // Ensure no crash or behavior change when ceiling is undefined
    const toolCallResult = makeInferenceResult({
      content: '',
      toolCalls: [{ id: 'tc-1', name: 'do_thing', arguments: {} }],
      usage: { inputTokens: 999999, outputTokens: 50 }, // Massive tokens but no ceiling set
      stopReason: 'tool_use',
    });
    const finalResult = makeInferenceResult({
      content: 'Normal completion.',
      toolCalls: undefined,
      stopReason: 'end',
    });

    const router = makeMockRouter([toolCallResult, finalResult]);
    const tool = makeSimpleToolDef('do_thing');
    const registry = new ToolRegistry();
    registry.register(tool);
    const ctx = makeContext(bus);
    const sessionManager = makeMockSessionManager();

    const result = await loop.run(
      'test-session',
      'test-model',
      sessionManager as unknown as SessionManager,
      router as unknown as ModelRouter,
      registry,
      ctx,
    );

    expect(result).toBe('Normal completion.');
  });

  it('allows memory tools during ceiling turn and runs mini-loop', async () => {
    // Simulate: ceiling hit, model calls memory_write, then produces summary
    const mainToolCall = makeInferenceResult({
      content: '',
      toolCalls: [{ id: 'tc-1', name: 'do_thing', arguments: {} }],
      usage: { inputTokens: 85000, outputTokens: 50 },
      stopReason: 'tool_use',
    });
    // Ceiling turn iteration 1: model calls memory_write
    const ceilingWriteCall = makeInferenceResult({
      content: '',
      toolCalls: [{ id: 'tc-mem', name: 'memory_write', arguments: { path: 'memory/test.md', content: 'findings' } }],
      usage: { inputTokens: 86000, outputTokens: 30 },
      stopReason: 'tool_use',
    });
    // Ceiling turn iteration 2: model produces summary text
    const ceilingSummary = makeInferenceResult({
      content: 'Saved findings to memory. Progress: completed X, remaining: Y.',
      toolCalls: undefined,
      usage: { inputTokens: 87000, outputTokens: 80 },
      stopReason: 'end',
    });

    const router = makeMockRouter([mainToolCall, ceilingWriteCall, ceilingSummary]);

    // Register both the main tool and a mock memory_write
    const mainTool = makeSimpleToolDef('do_thing', { result: 'ok' });
    const memWriteTool = makeSimpleToolDef('memory_write', { written: true });
    const registry = new ToolRegistry();
    registry.register(mainTool);
    registry.register(memWriteTool);

    const ctx = makeContext(bus);
    const history: SessionMessage[] = [];
    const sessionManager = {
      getHistory: vi.fn(() => [...history]),
      addMessage: vi.fn((key: string, msg: Partial<SessionMessage>) => {
        const full: SessionMessage = {
          id: crypto.randomUUID(),
          timestamp: Date.now(),
          tokenEstimate: 10,
          role: 'user' as const,
          content: '',
          ...msg,
        };
        history.push(full);
        return full;
      }),
      updateTokenUsage: vi.fn(),
      stripProcessedImages: vi.fn(() => 0),
      getTokenBudget: vi.fn(() => ({
        used: 85000,
        limit: 100000,
        remaining: 15000,
      })),
    };

    const result = await loop.run(
      'test-session',
      'test-model',
      sessionManager as unknown as SessionManager,
      router as unknown as ModelRouter,
      registry,
      ctx,
      25,
      false,
      undefined,
      undefined,
      undefined,
      { ceiling: 80000, allowedTools: ['memory_write'] },
    );

    expect(result).toBe('Saved findings to memory. Progress: completed X, remaining: Y.');

    // Router called 3 times: main tool call, ceiling memory_write, ceiling summary
    expect(router.route).toHaveBeenCalledTimes(3);

    // Second call (ceiling turn 1) should have memory_write tool available
    const secondCall = router.route.mock.calls[1]![0];
    expect(secondCall.tools).toBeDefined();
    expect(secondCall.tools).toHaveLength(1);
    expect(secondCall.tools[0].name).toBe('memory_write');

    // Third call (ceiling turn 2) should also have memory_write
    const thirdCall = router.route.mock.calls[2]![0];
    expect(thirdCall.tools).toBeDefined();

    // memory_write should have been executed during ceiling turn
    expect(memWriteTool.handler).toHaveBeenCalledTimes(1);
  });

  it('uses custom compaction instructions when provided', async () => {
    const toolCallResult = makeInferenceResult({
      content: '',
      toolCalls: [{ id: 'tc-1', name: 'do_thing', arguments: {} }],
      usage: { inputTokens: 85000, outputTokens: 50 },
      stopReason: 'tool_use',
    });
    const summaryResult = makeInferenceResult({
      content: 'Custom summary.',
      toolCalls: undefined,
      stopReason: 'end',
    });

    const router = makeMockRouter([toolCallResult, summaryResult]);
    const registry = new ToolRegistry();
    registry.register(makeSimpleToolDef('do_thing'));
    const ctx = makeContext(bus);
    const history: SessionMessage[] = [];
    const sessionManager = {
      getHistory: vi.fn(() => [...history]),
      addMessage: vi.fn((key: string, msg: Partial<SessionMessage>) => {
        const full: SessionMessage = {
          id: crypto.randomUUID(), timestamp: Date.now(), tokenEstimate: 10,
          role: 'user' as const, content: '', ...msg,
        };
        history.push(full);
        return full;
      }),
      updateTokenUsage: vi.fn(),
      stripProcessedImages: vi.fn(() => 0),
      getTokenBudget: vi.fn(() => ({ used: 85000, limit: 100000, remaining: 15000 })),
    };

    const customInstructions = 'Focus on decisions and commitments. Ignore emotional context.';

    await loop.run(
      'test-session', 'test-model',
      sessionManager as unknown as SessionManager,
      router as unknown as ModelRouter,
      registry, ctx, 25, false,
      undefined, undefined, undefined,
      { ceiling: 80000, instructions: customInstructions },
    );

    // Verify custom instructions were injected
    const addedMessages = sessionManager.addMessage.mock.calls.map((c: any[]) => c[1]);
    const ceilingSysMsg = addedMessages.find(
      (m: any) => m.role === 'user' && typeof m.content === 'string' &&
        m.content.includes('Focus on decisions and commitments'),
    );
    expect(ceilingSysMsg).toBeDefined();
  });

  it('stops iterating when done=true chunk arrives mid-stream', async () => {
    const chunks: InferenceChunk[] = [
      { delta: 'first', done: false },
      { delta: '', done: true }, // stop here
      { delta: 'should not appear', done: false }, // never yielded in practice but guard
    ];
    const router = makeStreamMockRouter(chunks);
    const sessionManager = makeMockSessionManager();
    const registry = new ToolRegistry();
    const ctx = makeContext(bus);

    const chunkEvents: InferenceChunkEvent[] = [];
    bus.subscribe(InferenceChunkEvent, (e) => { chunkEvents.push(e); });

    const result = await loop.run(
      'test-session',
      'test-model',
      sessionManager as unknown as SessionManager,
      router as unknown as ModelRouter,
      registry,
      ctx,
      25,
      true,
    );

    expect(result).toBe('first');
    expect(chunkEvents).toHaveLength(1);
    expect(chunkEvents[0]!.delta).toBe('first');
  });
});

// ─── Interrupt (hasPendingMessage) ──────────────────────────────────────────

describe('hasPendingMessage interrupt', () => {
  let loop: InferenceLoop;
  let bus: EventBus;

  beforeEach(() => {
    loop = new InferenceLoop();
    bus = new EventBus();
  });

  it('interrupts tool chain when pending message detected after iteration 0', async () => {
    const tool = makeSimpleToolDef('test_tool');
    const registry = new ToolRegistry();
    registry.register(tool);

    // Router returns tool calls on first two responses, then final text
    const router = makeMockRouter([
      makeInferenceResult({
        content: '',
        toolCalls: [{ id: 'tc1', name: 'test_tool', arguments: {} }],
        stopReason: 'tool_use',
      }),
      makeInferenceResult({
        content: '',
        toolCalls: [{ id: 'tc2', name: 'test_tool', arguments: {} }],
        stopReason: 'tool_use',
      }),
      makeInferenceResult({ content: 'Final answer' }),
    ]);

    const sm = makeMockSessionManager([
      { id: '1', role: 'user', content: 'Hello', timestamp: Date.now(), tokenEstimate: 5 },
    ]);

    // Always signal pending — interrupt will happen at iteration 1
    // (iteration 0 is skipped by the `iteration > 0` guard)
    const result = await loop.run(
      'test-session',
      'test-model',
      sm as unknown as SessionManager,
      router as unknown as ModelRouter,
      registry,
      makeContext(bus),
      25,
      false,
      undefined, // isCancelled
      undefined, // systemPromptTiers
      undefined, // onProgress
      undefined, // contextCeiling
      () => true, // always has pending message
    );

    // Should return empty string (interrupted at iteration 1)
    expect(result).toBe('');
    // Router called once (iteration 0 completes), interrupt fires before iteration 1's inference
    expect(router.route).toHaveBeenCalledTimes(1);
    // Tool executed once (from iteration 0's tool call)
    expect(tool.handler).toHaveBeenCalledTimes(1);
  });

  it('does not interrupt on iteration 0', async () => {
    const registry = new ToolRegistry();
    const router = makeMockRouter([
      makeInferenceResult({ content: 'Quick response' }),
    ]);

    const sm = makeMockSessionManager([
      { id: '1', role: 'user', content: 'Hello', timestamp: Date.now(), tokenEstimate: 5 },
    ]);

    // Always says there's a pending message — but iteration 0 should complete
    const result = await loop.run(
      'test-session',
      'test-model',
      sm as unknown as SessionManager,
      router as unknown as ModelRouter,
      registry,
      makeContext(bus),
      25,
      false,
      undefined,
      undefined,
      undefined,
      undefined,
      () => true, // always pending
    );

    // Should get the response, not interrupted
    expect(result).toBe('Quick response');
    expect(router.route).toHaveBeenCalledTimes(1);
  });

  it('does not interrupt when no pending message', async () => {
    const tool = makeSimpleToolDef('test_tool');
    const registry = new ToolRegistry();
    registry.register(tool);

    const router = makeMockRouter([
      makeInferenceResult({
        content: '',
        toolCalls: [{ id: 'tc1', name: 'test_tool', arguments: {} }],
        stopReason: 'tool_use',
      }),
      makeInferenceResult({ content: 'Done' }),
    ]);

    const sm = makeMockSessionManager([
      { id: '1', role: 'user', content: 'Hello', timestamp: Date.now(), tokenEstimate: 5 },
    ]);

    const result = await loop.run(
      'test-session',
      'test-model',
      sm as unknown as SessionManager,
      router as unknown as ModelRouter,
      registry,
      makeContext(bus),
      25,
      false,
      undefined,
      undefined,
      undefined,
      undefined,
      () => false, // never pending
    );

    expect(result).toBe('Done');
    expect(router.route).toHaveBeenCalledTimes(2);
    expect(tool.handler).toHaveBeenCalledTimes(1);
  });
});
