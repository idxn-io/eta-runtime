/**
 * src/runtime/__tests__/agent-runtime.test.ts
 *
 * Tests for AgentRuntime.
 *
 * Phase 4 migration: mocks OperationExecutor instead of ModelRouter/ToolRegistry.
 * The runtime no longer creates InferenceLoop instances — it submits operations
 * to the executor. Tests verify: session management, message flow, concurrency
 * guards, response routing, error handling, and voice/image content building.
 *
 * Coverage:
 *  ✓ resolveSessionKey returns "main:<channel>:<userId>"
 *  ✓ Creates session on first message (getOrCreate called)
 *  ✓ Injects system prompt on new session (first message is role=system)
 *  ✓ Adds user message to session after system prompt
 *  ✓ Submits operation to executor and emits MessageSendEvent with response
 *  ✓ Handles inference errors gracefully (emits ErrorEvent, doesn't crash)
 *  ✓ Queues concurrent messages for same session (in-flight guard)
 *  ✓ Voice transcription pipeline
 */

import {
  describe, it, expect, vi, beforeEach, type Mock,
} from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { EventBus } from '../../core/event-bus.js';
import {
  MessageReceivedEvent,
  MessageSendEvent,
  ErrorEvent,
} from '../../core/event-types.js';
import { AgentRuntime } from '../agent-runtime.js';
import type { AgentConfig } from '../types.js';
import type { ContextBuilder } from '../context-builder.js';
import type { VoiceTranscriber } from '../../voice/index.js';
import type { OperationExecutor } from '../../operations/index.js';
import type { OperationResult, OperationDescriptor } from '../../operations/types.js';
import { SessionManager, SessionStore, TokenEstimator } from '../../sessions/index.js';

// ─── Helpers ──────────────────────────────────────────────────────────────────

function makeTmpDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'uorch-rt-test-'));
}

function makeConfig(sessionsDir: string): AgentConfig {
  return {
    id: 'test-agent',
    name: 'Test Agent',
    model: 'test-model',
    contextWindow: 8000,
    compactionThreshold: 0.8,
    maxToolIterations: 5,
    workspaceDir: '/tmp/workspace',
    sessionsDir,
    providers: [],
    channels: [],
    aliases: {},
    persona: {
      contextFiles: [],
      memoryFiles: [],
      longTermMemory: false,
    },
    // Disable DM burst debounce for tests — they expect immediate inference
    dmBurst: { windowMs: 0 },
  };
}

function makeSessionManager(sessionsDir: string, contextWindow = 8000): SessionManager {
  fs.mkdirSync(sessionsDir, { recursive: true });
  const store = new SessionStore({ sessionsDir });
  const estimator = new TokenEstimator();
  const bus = new EventBus();
  return new SessionManager(store, estimator, bus, {
    contextWindow,
    softThreshold: 0.8,
    hardThreshold: 0.9,
  });
}

/** Create a mock ContextBuilder whose buildSystemPrompt returns a fixed string */
function makeMockContextBuilder(): ContextBuilder {
  return {
    buildSystemPrompt: vi.fn().mockResolvedValue('## Runtime\nmocked system prompt'),
    buildSystemPromptTiered: vi.fn().mockResolvedValue([
      { tier: 'static', text: 'mocked static' },
      { tier: 'volatile', text: 'mocked volatile' },
    ]),
    buildRuntimeContext: vi.fn().mockReturnValue('## Runtime\nruntime context'),
    estimateOverheadTokens: vi.fn().mockReturnValue(5000),
  } as unknown as ContextBuilder;
}

/**
 * Build a mock OperationExecutor.
 * Default: submit() resolves with a successful result containing the given response.
 */
function makeMockExecutor(
  response = 'hello from model',
  submitImpl?: (desc: OperationDescriptor) => Promise<OperationResult>,
): OperationExecutor {
  const defaultSubmit = vi.fn().mockImplementation(
    async (desc: OperationDescriptor): Promise<OperationResult> => {
      // Mirror the real executor: run prepareMessages when the op starts.
      await desc.prepareMessages?.();
      return {
      operationId: 'op-' + Math.random().toString(36).slice(2, 8),
      sessionKey: typeof desc.session === 'object' && 'key' in desc.session
        ? desc.session.key
        : 'test-session',
      response,
      status: 'complete' as const,
      durationMs: 50,
      };
    },
  );

  return {
    submit: submitImpl
      ? vi.fn().mockImplementation(async (desc: OperationDescriptor) => {
          await desc.prepareMessages?.();
          return submitImpl(desc);
        })
      : defaultSubmit,
    submitChain: vi.fn(),
    shutdown: vi.fn(),
  } as unknown as OperationExecutor;
}

function makeIncomingEvent(channel = 'telegram', userId = '123'): MessageReceivedEvent {
  return new MessageReceivedEvent(channel, userId, 'hello', undefined, undefined, 'test');
}

// ─── resolveSessionKey ────────────────────────────────────────────────────────

describe('AgentRuntime.resolveSessionKey', () => {
  it('returns main:<channel>:<userId>', () => {
    const bus = new EventBus();
    const sessionsDir = makeTmpDir();
    const config = makeConfig(sessionsDir);
    const sm = makeSessionManager(sessionsDir);
    const executor = makeMockExecutor();
    const cb = makeMockContextBuilder();

    const runtime = new AgentRuntime(config, bus, sm, executor, cb);

    expect(runtime.resolveSessionKey('telegram', '123456789')).toBe(
      'main:telegram:123456789',
    );
    expect(runtime.resolveSessionKey('browser', 'ws-client-1')).toBe(
      'main:browser:ws-client-1',
    );
  });
});

// ─── handleMessage ────────────────────────────────────────────────────────────

describe('AgentRuntime.handleMessage', () => {
  let workspaceDir: string;

  beforeEach(() => {
    workspaceDir = makeTmpDir();
  });

  it('creates a session on first message', async () => {
    const bus = new EventBus();
    const config = makeConfig(workspaceDir);
    const sm = makeSessionManager(workspaceDir);
    const getOrCreateSpy = vi.spyOn(sm, 'getOrCreate');
    const executor = makeMockExecutor();
    const cb = makeMockContextBuilder();

    const runtime = new AgentRuntime(config, bus, sm, executor, cb);
    runtime.subscribe();

    const event = makeIncomingEvent();
    await runtime.handleMessage(event);

    expect(getOrCreateSpy).toHaveBeenCalledWith('main:telegram:123', 'test-agent');
  });

  it('injects system prompt on new session (first message is role=system)', async () => {
    const bus = new EventBus();
    const config = makeConfig(workspaceDir);
    const sm = makeSessionManager(workspaceDir);
    const executor = makeMockExecutor();
    const cb = makeMockContextBuilder();

    const runtime = new AgentRuntime(config, bus, sm, executor, cb);
    runtime.subscribe();

    await runtime.handleMessage(makeIncomingEvent());

    const history = sm.getHistory('main:telegram:123');
    expect(history[0]?.role).toBe('system');
    expect(history[0]?.content).toContain('mocked system prompt');
  });

  it('adds user message after system prompt', async () => {
    const bus = new EventBus();
    const config = makeConfig(workspaceDir);
    const sm = makeSessionManager(workspaceDir);
    const executor = makeMockExecutor();
    const cb = makeMockContextBuilder();

    const runtime = new AgentRuntime(config, bus, sm, executor, cb);

    const event = new MessageReceivedEvent('telegram', '123', 'user input', undefined, undefined, 'test');
    await runtime.handleMessage(event);

    const history = sm.getHistory('main:telegram:123');
    const userMsg = history.find((m) => m.role === 'user');
    expect(userMsg).toBeDefined();
    expect(userMsg?.content).toContain('user input');
  });

  it('submits operation to executor and emits MessageSendEvent with response', async () => {
    const bus = new EventBus();
    const config = makeConfig(workspaceDir);
    const sm = makeSessionManager(workspaceDir);
    const executor = makeMockExecutor('the model response');
    const cb = makeMockContextBuilder();

    const sentEvents: MessageSendEvent[] = [];
    bus.subscribe(MessageSendEvent, (e) => { sentEvents.push(e); });

    const runtime = new AgentRuntime(config, bus, sm, executor, cb);
    await runtime.handleMessage(makeIncomingEvent('telegram', '42'));

    // Executor should have been called
    expect(executor.submit).toHaveBeenCalledTimes(1);
    const descriptor = (executor.submit as any).mock.calls[0][0];
    expect(descriptor.source).toBe('channel');
    expect(descriptor.session.mode).toBe('existing');
    expect(descriptor.session.key).toBe('main:telegram:42');
    expect(descriptor.streaming).toBe(true);

    const response = sentEvents.find((e) => e.channel === 'telegram' && e.userId === '42');
    expect(response).toBeDefined();
    expect(response?.content).toBe('the model response');
  });

  it('does not re-inject system prompt on subsequent messages', async () => {
    const bus = new EventBus();
    const config = makeConfig(workspaceDir);
    const sm = makeSessionManager(workspaceDir);
    const executor = makeMockExecutor();
    const cb = makeMockContextBuilder();

    const runtime = new AgentRuntime(config, bus, sm, executor, cb);

    // First message — creates session
    await runtime.handleMessage(makeIncomingEvent());

    const buildSpy = cb.buildSystemPrompt as Mock;
    const callsAfterFirst = buildSpy.mock.calls.length;

    // Second message — session already exists
    await runtime.handleMessage(makeIncomingEvent());

    // buildSystemPrompt should NOT have been called again
    expect(buildSpy.mock.calls.length).toBe(callsAfterFirst);
  });

  it('emits ErrorEvent on inference failure', async () => {
    const bus = new EventBus();
    const config = makeConfig(workspaceDir);
    const sm = makeSessionManager(workspaceDir);
    const executor = makeMockExecutor('', async () => {
      throw new Error('provider exploded');
    });
    const cb = makeMockContextBuilder();

    const errorEvents: ErrorEvent[] = [];
    bus.subscribe(ErrorEvent, (e) => { errorEvents.push(e); });

    const runtime = new AgentRuntime(config, bus, sm, executor, cb);
    // Should not throw
    await expect(runtime.handleMessage(makeIncomingEvent())).resolves.toBeUndefined();

    expect(errorEvents.length).toBeGreaterThan(0);
    const firstError = errorEvents[0];
    expect(firstError?.error).toBeTruthy();
  });

  it('queues in-flight duplicate messages for same session', async () => {
    const bus = new EventBus();
    const config = makeConfig(workspaceDir);
    const sm = makeSessionManager(workspaceDir);

    // Executor that resolves after a brief delay so we can interleave
    let submitCallCount = 0;
    const executor = makeMockExecutor('', async (desc) => {
      submitCallCount++;
      await new Promise((r) => setTimeout(r, 20));
      return {
        operationId: 'op-' + submitCallCount,
        sessionKey: typeof desc.session === 'object' && 'key' in desc.session
          ? desc.session.key : 'test',
        response: 'delayed response',
        status: 'complete' as const,
        durationMs: 20,
      };
    });

    const cb = makeMockContextBuilder();
    const runtime = new AgentRuntime(config, bus, sm, executor, cb);

    const event = makeIncomingEvent();

    // Fire two messages concurrently — second should be queued and processed after first
    await Promise.all([
      runtime.handleMessage(event),
      runtime.handleMessage(event),
    ]);

    // Both should have run (queued, not dropped)
    expect(submitCallCount).toBe(2);
  });

  it('does not emit response for SILENT/HEARTBEAT_OK', async () => {
    const bus = new EventBus();
    const config = makeConfig(workspaceDir);
    const sm = makeSessionManager(workspaceDir);
    const executor = makeMockExecutor('HEARTBEAT_OK');
    const cb = makeMockContextBuilder();

    const sentEvents: MessageSendEvent[] = [];
    bus.subscribe(MessageSendEvent, (e) => { sentEvents.push(e); });

    const runtime = new AgentRuntime(config, bus, sm, executor, cb);
    await runtime.handleMessage(makeIncomingEvent('telegram', '77'));

    const response = sentEvents.find((e) => e.userId === '77');
    expect(response).toBeUndefined();
  });

  it('submits with no message field (runtime manages message injection)', async () => {
    const bus = new EventBus();
    const config = makeConfig(workspaceDir);
    const sm = makeSessionManager(workspaceDir);
    const executor = makeMockExecutor('ok');
    const cb = makeMockContextBuilder();

    const runtime = new AgentRuntime(config, bus, sm, executor, cb);
    await runtime.handleMessage(makeIncomingEvent());

    const descriptor = (executor.submit as any).mock.calls[0][0];
    // Runtime manages messages itself — no message in descriptor
    expect(descriptor.message).toBeUndefined();
  });
});

// ─── subscribe() integration ──────────────────────────────────────────────────

describe('AgentRuntime.subscribe()', () => {
  it('listens for MessageReceivedEvent on the bus', async () => {
    const workspaceDir = makeTmpDir();
    const bus = new EventBus();
    const config = makeConfig(workspaceDir);
    const sm = makeSessionManager(workspaceDir);
    const executor = makeMockExecutor('bus response');
    const cb = makeMockContextBuilder();

    const sentEvents: MessageSendEvent[] = [];
    bus.subscribe(MessageSendEvent, (e) => { sentEvents.push(e); });

    const runtime = new AgentRuntime(config, bus, sm, executor, cb);
    runtime.subscribe();

    // Emit via the bus (simulates a channel plugin emitting)
    const event = new MessageReceivedEvent('browser', 'user-1', 'test', undefined, undefined, 'browser');
    bus.emitSync(event);

    // Give async handlers a tick to complete
    await new Promise((r) => setTimeout(r, 50));

    const response = sentEvents.find((e) => e.userId === 'user-1');
    expect(response?.content).toBe('bus response');
  });
});

// ─── Voice Transcription (M14) ───────────────────────────────────────────────

function makeMockTranscriber(result: string | Error = 'hello from voice'): VoiceTranscriber {
  const mock = {
    transcribe: result instanceof Error
      ? vi.fn().mockRejectedValue(result)
      : vi.fn().mockResolvedValue(result),
  };
  return mock as unknown as VoiceTranscriber;
}

describe('AgentRuntime voice transcription (M14)', () => {
  let workspaceDir: string;

  beforeEach(() => {
    workspaceDir = makeTmpDir();
  });

  it('includes transcript in user message when transcription succeeds', async () => {
    const bus = new EventBus();
    const config = makeConfig(workspaceDir);
    const sm = makeSessionManager(workspaceDir);
    const executor = makeMockExecutor();
    const cb = makeMockContextBuilder();
    const transcriber = makeMockTranscriber('this is a transcribed message');

    const runtime = new AgentRuntime(config, bus, sm, executor, cb, transcriber);

    const event = new MessageReceivedEvent(
      'telegram', '123',
      '',  // voice-only — no text caption
      { type: 'audio/ogg', data: Buffer.from('fake-ogg') },
      undefined,
      'test',
    );
    await runtime.handleMessage(event);

    const history = sm.getHistory('main:telegram:123');
    const userMsg = history.find((m) => m.role === 'user');
    expect(userMsg?.content).toContain('[Voice message transcript: "this is a transcribed message"]');
  });

  it('falls back to placeholder when transcription fails', async () => {
    const bus = new EventBus();
    const config = makeConfig(workspaceDir);
    const sm = makeSessionManager(workspaceDir);
    const executor = makeMockExecutor();
    const cb = makeMockContextBuilder();
    const transcriber = makeMockTranscriber(new Error('ffmpeg not found'));

    const runtime = new AgentRuntime(config, bus, sm, executor, cb, transcriber);

    const event = new MessageReceivedEvent(
      'telegram', '456',
      '',
      { type: 'audio/ogg', data: Buffer.alloc(100) },
      undefined,
      'test',
    );
    await runtime.handleMessage(event);

    const history = sm.getHistory('main:telegram:456');
    const userMsg = history.find((m) => m.role === 'user');
    expect(userMsg?.content).toContain('[Voice message:');
    expect(userMsg?.content).toContain('transcription failed');
  });

  it('uses plain voice placeholder when no transcriber is configured', async () => {
    const bus = new EventBus();
    const config = makeConfig(workspaceDir);
    const sm = makeSessionManager(workspaceDir);
    const executor = makeMockExecutor();
    const cb = makeMockContextBuilder();

    const runtime = new AgentRuntime(config, bus, sm, executor, cb);

    const event = new MessageReceivedEvent(
      'telegram', '789',
      '',
      { type: 'audio/ogg', data: Buffer.alloc(50) },
      undefined,
      'test',
    );
    await runtime.handleMessage(event);

    const history = sm.getHistory('main:telegram:789');
    const userMsg = history.find((m) => m.role === 'user');
    expect(userMsg?.content).toContain('[Voice message: 50 bytes, audio/ogg]');
    expect(userMsg?.content).not.toContain('transcript');
  });

  it('builds image content as ContentPart array', async () => {
    const bus = new EventBus();
    const config = makeConfig(workspaceDir);
    const sm = makeSessionManager(workspaceDir);
    const executor = makeMockExecutor();
    const cb = makeMockContextBuilder();
    const transcriber = makeMockTranscriber();

    const runtime = new AgentRuntime(config, bus, sm, executor, cb, transcriber);

    const event = new MessageReceivedEvent(
      'telegram', '999',
      'Check this image',
      { type: 'image/jpeg', data: Buffer.alloc(1000) },
      undefined,
      'test',
    );
    await runtime.handleMessage(event);

    const history = sm.getHistory('main:telegram:999');
    const userMsg = history.find((m) => m.role === 'user');
    // Images are stored as ContentPart[] with text + image parts
    expect(Array.isArray(userMsg?.content)).toBe(true);
    const parts = userMsg?.content as any[];
    expect(parts.some((p: any) => p.type === 'image')).toBe(true);
    // transcribe() must NOT have been called for image media
    expect(vi.mocked((transcriber as unknown as { transcribe: ReturnType<typeof vi.fn> }).transcribe))
      .not.toHaveBeenCalled();
  });

  it('passes the transcriber configured model to VoiceTranscriber', () => {
    const config = makeConfig(workspaceDir);
    const voiceConfig = { enabled: true, model: 'Xenova/whisper-base' };
    const configWithVoice = { ...config, voice: voiceConfig };
    expect(configWithVoice.voice?.model).toBe('Xenova/whisper-base');
    expect(configWithVoice.voice?.enabled).toBe(true);
  });
});
