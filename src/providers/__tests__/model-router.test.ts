/**
 * src/providers/__tests__/model-router.test.ts
 *
 * Tests for the model router layer.
 *
 * All providers are mocked — no real API calls happen here.
 * Tests focus on behavior (routing decisions, fallbacks, streaming, event bus
 * integration) rather than implementation details.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { ModelRouter } from '../model-router.js';
import { ModelRouterSystem } from '../model-router-system.js';
import { EventBus } from '../../core/index.js';
import {
  InferenceRequestEvent,
  InferenceResponseEvent,
  InferenceChunkEvent,
  ErrorEvent,
} from '../../core/index.js';
import type {
  LLMProvider,
  InferenceRequest,
  InferenceResult,
  InferenceChunk,
} from '../types.js';

// ─── Mock Provider Factory ────────────────────────────────────────────────────

function makeMockProvider(
  id: string,
  overrides?: Partial<LLMProvider>,
): LLMProvider {
  const defaultResult: InferenceResult = {
    content: `Response from ${id}`,
    usage: { inputTokens: 100, outputTokens: 50 },
    model: `${id}-model`,
    stopReason: 'end',
  };

  return {
    id,
    sendMessage: vi.fn().mockResolvedValue(defaultResult),
    streamMessage: vi.fn().mockImplementation(async function* () {
      yield { delta: `chunk from ${id}`, done: false } satisfies InferenceChunk;
      yield { delta: '', done: true } satisfies InferenceChunk;
    }),
    isAvailable: vi.fn().mockResolvedValue(true),
    ...overrides,
  };
}

// ─── Alias Resolution ─────────────────────────────────────────────────────────

describe('ModelRouter — alias resolution', () => {
  it('resolves a registered alias to provider + modelId', () => {
    const router = new ModelRouter();
    const provider = makeMockProvider('anthropic');
    router.registerProvider(provider);
    router.registerAlias('opus', 'claude-opus-4-5', 'anthropic');

    const resolved = router.resolveModel('opus');
    expect(resolved.provider).toBe(provider);
    expect(resolved.modelId).toBe('claude-opus-4-5');
  });

  it('resolves a raw model ID when no alias exists', () => {
    const router = new ModelRouter();
    const provider = makeMockProvider('anthropic');
    router.registerProvider(provider);

    const resolved = router.resolveModel('claude-3-5-haiku');
    expect(resolved.provider).toBe(provider);
    expect(resolved.modelId).toBe('claude-3-5-haiku');
  });

  it('throws when alias references an unregistered provider', () => {
    const router = new ModelRouter();
    router.registerAlias('opus', 'claude-opus-4-5', 'anthropic');
    // anthropic provider not registered

    expect(() => router.resolveModel('opus')).toThrow(
      "provider 'anthropic' not registered",
    );
  });

  it('throws when no providers are registered at all', () => {
    const router = new ModelRouter();
    expect(() => router.resolveModel('claude-haiku')).toThrow('no providers registered');
  });

  it('infers anthropic provider from claude- prefix', () => {
    const router = new ModelRouter();
    const anthropicProvider = makeMockProvider('anthropic');
    const openaiProvider = makeMockProvider('openai-compat');
    router.registerProvider(anthropicProvider);
    router.registerProvider(openaiProvider);

    const resolved = router.resolveModel('claude-3-5-sonnet');
    expect(resolved.provider.id).toBe('anthropic');
  });

  it('infers openai-compat provider for non-claude model IDs', () => {
    const router = new ModelRouter();
    const anthropicProvider = makeMockProvider('anthropic');
    const openaiProvider = makeMockProvider('openai-compat');
    router.registerProvider(anthropicProvider);
    router.registerProvider(openaiProvider);

    const resolved = router.resolveModel('gpt-4o');
    expect(resolved.provider.id).toBe('openai-compat');
  });
});

// ─── Provider Selection ────────────────────────────────────────────────────────

describe('ModelRouter — provider selection based on model prefix', () => {
  it('routes claude- models to anthropic provider', async () => {
    const router = new ModelRouter();
    const anthropic = makeMockProvider('anthropic');
    const openai = makeMockProvider('openai-compat');
    router.registerProvider(anthropic);
    router.registerProvider(openai);

    await router.route({ messages: [], model: 'claude-3-5-haiku' });
    expect(anthropic.sendMessage).toHaveBeenCalledOnce();
    expect(openai.sendMessage).not.toHaveBeenCalled();
  });

  it('routes gpt- models to openai-compat provider', async () => {
    const router = new ModelRouter();
    const anthropic = makeMockProvider('anthropic');
    const openai = makeMockProvider('openai-compat');
    router.registerProvider(anthropic);
    router.registerProvider(openai);

    await router.route({ messages: [], model: 'gpt-4o' });
    expect(openai.sendMessage).toHaveBeenCalledOnce();
    expect(anthropic.sendMessage).not.toHaveBeenCalled();
  });

  it('passes resolved model ID to provider (not the alias)', async () => {
    const router = new ModelRouter();
    const provider = makeMockProvider('anthropic');
    router.registerProvider(provider);
    router.registerAlias('haiku', 'claude-3-5-haiku-20241022', 'anthropic');

    await router.route({ messages: [], model: 'haiku' });

    const call = (provider.sendMessage as ReturnType<typeof vi.fn>).mock.calls[0][0] as InferenceRequest;
    expect(call.model).toBe('claude-3-5-haiku-20241022');
  });
});

// ─── Fallback Chain ────────────────────────────────────────────────────────────

describe('ModelRouter — fallback chain', () => {
  it('uses fallback when primary fails', async () => {
    const router = new ModelRouter();
    const primary = makeMockProvider('anthropic', {
      sendMessage: vi.fn().mockRejectedValue(new Error('rate limit')),
    });
    const fallback = makeMockProvider('openai-compat');
    router.registerProvider(primary);
    router.registerProvider(fallback);
    router.registerAlias('fast', 'claude-3-5-haiku', 'anthropic');
    router.registerAlias('fast-fallback', 'gpt-4o-mini', 'openai-compat');
    router.setFallbacks('fast', ['fast-fallback']);

    const result = await router.route({ messages: [], model: 'fast' });
    expect(result.content).toBe('Response from openai-compat');
    expect(primary.sendMessage).toHaveBeenCalledOnce();
    expect(fallback.sendMessage).toHaveBeenCalledOnce();
  });

  it('throws primary error when all fallbacks also fail', async () => {
    const router = new ModelRouter();
    const primary = makeMockProvider('anthropic', {
      sendMessage: vi.fn().mockRejectedValue(new Error('primary error')),
    });
    const fallback = makeMockProvider('openai-compat', {
      sendMessage: vi.fn().mockRejectedValue(new Error('fallback error')),
    });
    router.registerProvider(primary);
    router.registerProvider(fallback);
    router.registerAlias('model-a', 'claude-opus', 'anthropic');
    router.registerAlias('model-b', 'gpt-4', 'openai-compat');
    router.setFallbacks('model-a', ['model-b']);

    await expect(
      router.route({ messages: [], model: 'model-a' }),
    ).rejects.toThrow('primary error');
  });

  it('does NOT fall back on the SDK client-side "Streaming is required" error', async () => {
    const router = new ModelRouter();
    const err = new Error(
      'Streaming is required for operations that may take longer than 10 minutes. See https://github.com/anthropics/anthropic-sdk-typescript#long-requests for more details',
    );
    const primary = makeMockProvider('anthropic', { sendMessage: vi.fn().mockRejectedValue(err) });
    const fallback = makeMockProvider('openai-compat');
    router.registerProvider(primary);
    router.registerProvider(fallback);
    router.registerAlias('big', 'claude-opus-x', 'anthropic');
    router.registerAlias('small', 'gpt-4o-mini', 'openai-compat');
    router.setFallbacks('big', ['small']);

    await expect(router.route({ messages: [], model: 'big' })).rejects.toThrow('Streaming is required');
    expect(fallback.sendMessage).not.toHaveBeenCalled();
    expect(router.getLastFallback()).toBeNull();
  });

  it('succeeds without fallback chain on primary success', async () => {
    const router = new ModelRouter();
    const provider = makeMockProvider('anthropic');
    router.registerProvider(provider);

    const result = await router.route({ messages: [], model: 'claude-3-5-haiku' });
    expect(result.content).toBe('Response from anthropic');
  });
});

// ─── Streaming ────────────────────────────────────────────────────────────────

describe('ModelRouter — streaming', () => {
  it('yields chunks then done from routeStream', async () => {
    const router = new ModelRouter();
    const provider = makeMockProvider('anthropic');
    router.registerProvider(provider);

    const chunks: InferenceChunk[] = [];
    for await (const chunk of router.routeStream({ messages: [], model: 'claude-3-5-haiku' })) {
      chunks.push(chunk);
    }

    expect(chunks).toHaveLength(2);
    expect(chunks[0]).toMatchObject({ delta: 'chunk from anthropic', done: false });
    expect(chunks[chunks.length - 1]).toMatchObject({ done: true });
  });

  it('falls back to streaming fallback on stream error', async () => {
    const router = new ModelRouter();
    const primary = makeMockProvider('anthropic', {
      streamMessage: vi.fn().mockImplementation(async function* () {
        throw new Error('stream error');
        // eslint-disable-next-line @typescript-eslint/no-unreachable
        yield { delta: '', done: true } satisfies InferenceChunk;
      }),
    });
    const fallback = makeMockProvider('openai-compat');
    router.registerProvider(primary);
    router.registerProvider(fallback);
    router.registerAlias('claude', 'claude-3-5-haiku', 'anthropic');
    router.registerAlias('gpt', 'gpt-4o-mini', 'openai-compat');
    router.setFallbacks('claude', ['gpt']);

    const chunks: InferenceChunk[] = [];
    for await (const chunk of router.routeStream({ messages: [], model: 'claude' })) {
      chunks.push(chunk);
    }

    expect(chunks.some((c) => c.delta === 'chunk from openai-compat')).toBe(true);
  });
});

// ─── Error Handling ────────────────────────────────────────────────────────────

describe('ModelRouter — error handling', () => {
  it('propagates errors from route() when no fallback registered', async () => {
    const router = new ModelRouter();
    const provider = makeMockProvider('anthropic', {
      sendMessage: vi.fn().mockRejectedValue(new Error('auth error')),
    });
    router.registerProvider(provider);

    await expect(
      router.route({ messages: [], model: 'claude-3-5-haiku' }),
    ).rejects.toThrow('auth error');
  });
});

// ─── Cost Tracking ─────────────────────────────────────────────────────────────

describe('ModelRouter — cost tracking', () => {
  it('records usage after successful route()', async () => {
    const router = new ModelRouter();
    const provider = makeMockProvider('anthropic');
    router.registerProvider(provider);
    vi.spyOn(console, 'log').mockImplementation(() => {});

    await router.route({ messages: [], model: 'claude-3-5-haiku' });

    const log = router.peekUsageLog();
    expect(log).toHaveLength(1);
    expect(log[0].provider).toBe('anthropic');
    expect(log[0].inputTokens).toBe(100);
    expect(log[0].outputTokens).toBe(50);
  });

  it('drainUsageLog clears the log', async () => {
    const router = new ModelRouter();
    const provider = makeMockProvider('anthropic');
    router.registerProvider(provider);
    vi.spyOn(console, 'log').mockImplementation(() => {});

    await router.route({ messages: [], model: 'claude-3-5-haiku' });
    const drained = router.drainUsageLog();
    expect(drained).toHaveLength(1);
    expect(router.peekUsageLog()).toHaveLength(0);
  });

  it('logs usage to console for observability', async () => {
    const router = new ModelRouter();
    const provider = makeMockProvider('anthropic');
    router.registerProvider(provider);
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

    await router.route({ messages: [], model: 'claude-3-5-haiku' });

    expect(logSpy).toHaveBeenCalledWith(
      expect.stringContaining('[ModelRouter] usage'),
    );
  });
});

// ─── Event Bus Integration ─────────────────────────────────────────────────────

describe('ModelRouterSystem — event bus integration', () => {
  let bus: EventBus;
  let router: ModelRouter;

  beforeEach(() => {
    bus = new EventBus();
    router = new ModelRouter();
    vi.spyOn(console, 'log').mockImplementation(() => {});
  });

  // EventBus.emit() uses `await sub.handler(event)` in its dispatch loop, so the
  // entire async handler chain — including the for-await over the stream and all
  // subsequent bus.emit() calls — is fully resolved before emit() returns.
  // No setTimeout/tick tricks needed; the await on bus.emit() is sufficient.

  it('InferenceRequestEvent → InferenceResponseEvent flow', async () => {
    const provider = makeMockProvider('anthropic', {
      streamMessage: vi.fn().mockImplementation(async function* () {
        yield { delta: 'hello', done: false } satisfies InferenceChunk;
        yield { delta: ' world', done: false } satisfies InferenceChunk;
        yield { delta: '', done: true } satisfies InferenceChunk;
      }),
    });
    router.registerProvider(provider);
    router.registerAlias('haiku', 'claude-3-5-haiku', 'anthropic');

    const _system = new ModelRouterSystem(router, bus);

    const responses: InferenceResponseEvent[] = [];
    bus.subscribe(InferenceResponseEvent, (e) => { responses.push(e); });

    await bus.emit(
      new InferenceRequestEvent('session-1', [], undefined, 'haiku', 'test'),
    );

    expect(responses).toHaveLength(1);
    expect(responses[0].content).toBe('hello world');
    expect(responses[0].sessionKey).toBe('session-1');
  });

  it('emits InferenceChunkEvent for each streaming delta', async () => {
    const provider = makeMockProvider('openai-compat', {
      streamMessage: vi.fn().mockImplementation(async function* () {
        yield { delta: 'A', done: false } satisfies InferenceChunk;
        yield { delta: 'B', done: false } satisfies InferenceChunk;
        yield { delta: 'C', done: false } satisfies InferenceChunk;
        yield { delta: '', done: true } satisfies InferenceChunk;
      }),
    });
    router.registerProvider(provider);

    const _system = new ModelRouterSystem(router, bus);

    const chunks: InferenceChunkEvent[] = [];
    bus.subscribe(InferenceChunkEvent, (e) => { chunks.push(e); });

    await bus.emit(
      new InferenceRequestEvent('session-2', [], undefined, 'gpt-4o', 'test'),
    );

    expect(chunks.map((c) => c.delta)).toEqual(['A', 'B', 'C']);
    expect(chunks.every((c) => c.sessionKey === 'session-2')).toBe(true);
  });

  it('emits ErrorEvent on provider failure', async () => {
    const provider = makeMockProvider('anthropic', {
      streamMessage: vi.fn().mockImplementation(async function* () {
        throw new Error('provider down');
        // eslint-disable-next-line @typescript-eslint/no-unreachable
        yield { delta: '', done: true } satisfies InferenceChunk;
      }),
    });
    router.registerProvider(provider);

    const _system = new ModelRouterSystem(router, bus);
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    const errors: ErrorEvent[] = [];
    bus.subscribe(ErrorEvent, (e) => { errors.push(e); });

    await bus.emit(
      new InferenceRequestEvent('session-err', [], undefined, 'claude-3-5-haiku', 'test'),
    );

    expect(errors).toHaveLength(1);
    expect(errors[0].sessionKey).toBe('session-err');
    expect(errors[0].severity).toBe('error');
    expect(errorSpy).toHaveBeenCalled();
  });

  it('scopes events to the correct sessionKey', async () => {
    const provider = makeMockProvider('anthropic');
    router.registerProvider(provider);

    const _system = new ModelRouterSystem(router, bus);

    const responses: InferenceResponseEvent[] = [];
    bus.subscribe(InferenceResponseEvent, (e) => { responses.push(e); });

    await bus.emit(
      new InferenceRequestEvent('session-abc', [], undefined, 'claude-3-5-haiku', 'test'),
    );

    expect(responses[0]?.sessionKey).toBe('session-abc');
  });

  it('records estimated stream usage in router after streaming completes', async () => {
    const provider = makeMockProvider('anthropic', {
      streamMessage: vi.fn().mockImplementation(async function* () {
        // 'hello world' = 11 chars → Math.ceil(11/4) = 3 estimated tokens
        yield { delta: 'hello', done: false } satisfies InferenceChunk;
        yield { delta: ' world', done: false } satisfies InferenceChunk;
        yield { delta: '', done: true } satisfies InferenceChunk;
      }),
    });
    router.registerProvider(provider);
    router.registerAlias('haiku', 'claude-3-5-haiku', 'anthropic');

    const _system = new ModelRouterSystem(router, bus);

    await bus.emit(
      new InferenceRequestEvent('session-usage', [], undefined, 'haiku', 'test'),
    );

    const log = router.peekUsageLog();
    expect(log).toHaveLength(1);
    expect(log[0].provider).toBe('anthropic');
    expect(log[0].model).toBe('claude-3-5-haiku');
    // inputTokens is 0 (unavailable from streaming)
    expect(log[0].inputTokens).toBe(0);
    // outputTokens estimated: Math.ceil('hello world'.length / 4) = Math.ceil(11/4) = 3
    expect(log[0].outputTokens).toBe(3);
  });
});
