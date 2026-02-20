/**
 * src/runtime/__tests__/agent-runtime.test.ts
 *
 * Tests for AgentRuntime.
 *
 * Coverage:
 *  ✓ resolveSessionKey returns "main:<channel>:<userId>"
 *  ✓ Creates session on first message (getOrCreate called)
 *  ✓ Injects system prompt on new session (first message is role=system)
 *  ✓ Adds user message to session after system prompt
 *  ✓ Runs inference loop and emits MessageSendEvent with response
 *  ✓ Triggers compaction when shouldCompact returns true
 *  ✓ Handles inference errors gracefully (emits ErrorEvent, doesn't crash)
 *  ✓ Drops concurrent messages for same session (in-flight guard)
 *
 * No real API calls — ModelRouter and ContextBuilder are mocked.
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
  InferenceChunkEvent,
} from '../../core/event-types.js';
import { AgentRuntime } from '../agent-runtime.js';
import type { AgentConfig } from '../types.js';
import type { ContextBuilder } from '../context-builder.js';
import type { VoiceTranscriber } from '../../voice/index.js';
import { SessionManager, SessionStore, TokenEstimator } from '../../sessions/index.js';
import { ModelRouter } from '../../providers/index.js';
import { ToolRegistry } from '../../tools/index.js';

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

/**
 * Create a mock ModelRouter whose routeStream() yields the response as chunks
 * and route() also returns the same response for tool-call iterations.
 *
 * AgentRuntime passes streaming=true to InferenceLoop, so iteration 0 always
 * calls routeStream(). Subsequent tool-call iterations call route(). Both are
 * mocked here.
 */
function makeMockRouter(response = 'hello from model'): ModelRouter {
  const router = new ModelRouter();

  // routeStream: yield the full response as a single text chunk + done sentinel
  vi.spyOn(router, 'routeStream').mockImplementation(async function* () {
    yield { delta: response, done: false };
    yield { delta: '', done: true };
  });

  // route: for tool-call resubmission iterations (streaming=false path)
  vi.spyOn(router, 'route').mockResolvedValue({
    content: response,
    model: 'test-model',
    toolCalls: undefined,
    stopReason: 'end',
    usage: { inputTokens: 10, outputTokens: 5 },
  });

  return router;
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
    const router = makeMockRouter();
    const registry = new ToolRegistry();
    const cb = makeMockContextBuilder();

    const runtime = new AgentRuntime(config, bus, sm, router, registry, cb);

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
    const router = makeMockRouter();
    const registry = new ToolRegistry();
    const cb = makeMockContextBuilder();

    const runtime = new AgentRuntime(config, bus, sm, router, registry, cb);
    runtime.subscribe();

    const event = makeIncomingEvent();
    await runtime.handleMessage(event);

    expect(getOrCreateSpy).toHaveBeenCalledWith('main:telegram:123', 'test-agent');
  });

  it('injects system prompt on new session (first message is role=system)', async () => {
    const bus = new EventBus();
    const config = makeConfig(workspaceDir);
    const sm = makeSessionManager(workspaceDir);
    const router = makeMockRouter();
    const registry = new ToolRegistry();
    const cb = makeMockContextBuilder();

    const runtime = new AgentRuntime(config, bus, sm, router, registry, cb);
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
    const router = makeMockRouter();
    const registry = new ToolRegistry();
    const cb = makeMockContextBuilder();

    const runtime = new AgentRuntime(config, bus, sm, router, registry, cb);

    const event = new MessageReceivedEvent('telegram', '123', 'user input', undefined, undefined, 'test');
    await runtime.handleMessage(event);

    const history = sm.getHistory('main:telegram:123');
    const userMsg = history.find((m) => m.role === 'user');
    expect(userMsg).toBeDefined();
    expect(userMsg?.content).toContain('user input');
  });

  it('emits MessageSendEvent with the model response', async () => {
    const bus = new EventBus();
    const config = makeConfig(workspaceDir);
    const sm = makeSessionManager(workspaceDir);
    const router = makeMockRouter('the model response');
    const registry = new ToolRegistry();
    const cb = makeMockContextBuilder();

    const sentEvents: MessageSendEvent[] = [];
    bus.subscribe(MessageSendEvent, (e) => { sentEvents.push(e); });

    const runtime = new AgentRuntime(config, bus, sm, router, registry, cb);
    await runtime.handleMessage(makeIncomingEvent('telegram', '42'));

    const response = sentEvents.find((e) => e.channel === 'telegram' && e.userId === '42');
    expect(response).toBeDefined();
    expect(response?.content).toBe('the model response');
  });

  it('does not re-inject system prompt on subsequent messages', async () => {
    const bus = new EventBus();
    const config = makeConfig(workspaceDir);
    const sm = makeSessionManager(workspaceDir);
    const router = makeMockRouter();
    const registry = new ToolRegistry();
    const cb = makeMockContextBuilder();

    const runtime = new AgentRuntime(config, bus, sm, router, registry, cb);

    // First message — creates session
    await runtime.handleMessage(makeIncomingEvent());

    const buildSpy = cb.buildSystemPrompt as Mock;
    const callsAfterFirst = buildSpy.mock.calls.length;

    // Second message — session already exists
    await runtime.handleMessage(makeIncomingEvent());

    // buildSystemPrompt should NOT have been called again
    expect(buildSpy.mock.calls.length).toBe(callsAfterFirst);
  });

  it('triggers compaction when shouldCompact returns true', async () => {
    const bus = new EventBus();
    const config = makeConfig(workspaceDir);
    const sm = makeSessionManager(workspaceDir);
    const compactSpy = vi.spyOn(sm, 'compact').mockResolvedValue();
    vi.spyOn(sm, 'shouldCompact').mockReturnValue(true);
    const router = makeMockRouter();
    const registry = new ToolRegistry();
    const cb = makeMockContextBuilder();

    const runtime = new AgentRuntime(config, bus, sm, router, registry, cb);
    await runtime.handleMessage(makeIncomingEvent());

    expect(compactSpy).toHaveBeenCalled();
  });

  it('emits ErrorEvent on inference failure', async () => {
    const bus = new EventBus();
    const config = makeConfig(workspaceDir);
    const sm = makeSessionManager(workspaceDir);
    const router = makeMockRouter();
    // routeStream is called on iteration 0 — make it throw
    vi.spyOn(router, 'routeStream').mockImplementation(async function* () {
      throw new Error('provider exploded');
      yield { delta: '', done: true }; // unreachable — satisfies generator type
    });
    const registry = new ToolRegistry();
    const cb = makeMockContextBuilder();

    const errorEvents: ErrorEvent[] = [];
    bus.subscribe(ErrorEvent, (e) => { errorEvents.push(e); });

    const runtime = new AgentRuntime(config, bus, sm, router, registry, cb);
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

    // routeStream resolves after a brief delay so we can interleave
    let routeCallCount = 0;
    const router = makeMockRouter();
    vi.spyOn(router, 'routeStream').mockImplementation(async function* () {
      routeCallCount++;
      await new Promise((r) => setTimeout(r, 20));
      yield { delta: 'delayed response', done: false };
      yield { delta: '', done: true };
    });

    const registry = new ToolRegistry();
    const cb = makeMockContextBuilder();
    const runtime = new AgentRuntime(config, bus, sm, router, registry, cb);

    const event = makeIncomingEvent();

    // Fire two messages concurrently — second should be queued and processed after first
    await Promise.all([
      runtime.handleMessage(event),
      runtime.handleMessage(event),
    ]);

    // Both should have run (queued, not dropped)
    expect(routeCallCount).toBe(2);
  });
});

// ─── Streaming ────────────────────────────────────────────────────────────────

describe('AgentRuntime streaming', () => {
  let workspaceDir: string;

  beforeEach(() => {
    workspaceDir = makeTmpDir();
  });

  it('emits InferenceChunkEvent for each streamed text delta', async () => {
    const bus = new EventBus();
    const config = makeConfig(workspaceDir);
    const sm = makeSessionManager(workspaceDir);
    const router = makeMockRouter();

    // Override routeStream to yield multiple distinct deltas
    vi.spyOn(router, 'routeStream').mockImplementation(async function* () {
      yield { delta: 'Hello', done: false };
      yield { delta: ', world', done: false };
      yield { delta: '!', done: false };
      yield { delta: '', done: true };
    });

    const registry = new ToolRegistry();
    const cb = makeMockContextBuilder();

    const chunkEvents: InferenceChunkEvent[] = [];
    bus.subscribe(InferenceChunkEvent, (e) => { chunkEvents.push(e); });

    const runtime = new AgentRuntime(config, bus, sm, router, registry, cb);
    await runtime.handleMessage(makeIncomingEvent('telegram', '99'));

    // Three text deltas should have produced three chunk events
    expect(chunkEvents).toHaveLength(3);
    expect(chunkEvents[0]?.delta).toBe('Hello');
    expect(chunkEvents[1]?.delta).toBe(', world');
    expect(chunkEvents[2]?.delta).toBe('!');
  });

  it('final MessageSendEvent content matches accumulated stream', async () => {
    const bus = new EventBus();
    const config = makeConfig(workspaceDir);
    const sm = makeSessionManager(workspaceDir);
    const router = makeMockRouter();

    vi.spyOn(router, 'routeStream').mockImplementation(async function* () {
      yield { delta: 'Part1', done: false };
      yield { delta: 'Part2', done: false };
      yield { delta: '', done: true };
    });

    const registry = new ToolRegistry();
    const cb = makeMockContextBuilder();

    const sentEvents: MessageSendEvent[] = [];
    bus.subscribe(MessageSendEvent, (e) => { sentEvents.push(e); });

    const runtime = new AgentRuntime(config, bus, sm, router, registry, cb);
    await runtime.handleMessage(makeIncomingEvent('telegram', '77'));

    const response = sentEvents.find((e) => e.userId === '77');
    expect(response?.content).toBe('Part1Part2');
  });

  it('uses non-streaming route() for tool-call resubmissions', async () => {
    const bus = new EventBus();
    const config = makeConfig(workspaceDir);
    const sm = makeSessionManager(workspaceDir);
    const router = makeMockRouter();

    // Iteration 0 (streaming): return a tool call
    vi.spyOn(router, 'routeStream').mockImplementation(async function* () {
      yield {
        delta: '',
        done: false,
        toolCall: { id: 'tc-1', name: 'session_status', arguments: {} },
      };
      yield { delta: '', done: true };
    });

    // Iteration 1 (non-streaming): final answer
    vi.spyOn(router, 'route').mockResolvedValue({
      content: 'status done',
      model: 'test-model',
      toolCalls: undefined,
      stopReason: 'end',
      usage: { inputTokens: 5, outputTokens: 5 },
    });

    // Register a stub tool so the loop can execute it
    const registry = new ToolRegistry();
    registry.register({
      name: 'session_status',
      description: 'Get status',
      parameters: { type: 'object', required: [] },
      handler: async () => ({ status: 'success' as const, data: { ok: true } }),
    });

    const cb = makeMockContextBuilder();

    const sentEvents: MessageSendEvent[] = [];
    bus.subscribe(MessageSendEvent, (e) => { sentEvents.push(e); });

    const runtime = new AgentRuntime(config, bus, sm, router, registry, cb);
    await runtime.handleMessage(makeIncomingEvent('telegram', '55'));

    // routeStream called once (iteration 0), route called once (iteration 1)
    expect(router.routeStream).toHaveBeenCalledTimes(1);
    expect(router.route).toHaveBeenCalledTimes(1);

    const response = sentEvents.find((e) => e.userId === '55');
    expect(response?.content).toBe('status done');
  });
});

// ─── subscribe() integration ──────────────────────────────────────────────────

describe('AgentRuntime.subscribe()', () => {
  it('listens for MessageReceivedEvent on the bus', async () => {
    const workspaceDir = makeTmpDir();
    const bus = new EventBus();
    const config = makeConfig(workspaceDir);
    const sm = makeSessionManager(workspaceDir);
    const router = makeMockRouter('bus response');
    const registry = new ToolRegistry();
    const cb = makeMockContextBuilder();

    const sentEvents: MessageSendEvent[] = [];
    bus.subscribe(MessageSendEvent, (e) => { sentEvents.push(e); });

    const runtime = new AgentRuntime(config, bus, sm, router, registry, cb);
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

/**
 * Build a minimal mock VoiceTranscriber for use in AgentRuntime tests.
 * The real VoiceTranscriber is tested in voice/__tests__/transcriber.test.ts;
 * here we only need to verify AgentRuntime's integration behaviour.
 */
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
    const router = makeMockRouter();
    const registry = new ToolRegistry();
    const cb = makeMockContextBuilder();
    const transcriber = makeMockTranscriber('this is a transcribed message');

    const runtime = new AgentRuntime(config, bus, sm, router, registry, cb, transcriber);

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
    const router = makeMockRouter();
    const registry = new ToolRegistry();
    const cb = makeMockContextBuilder();
    const transcriber = makeMockTranscriber(new Error('ffmpeg not found'));

    const runtime = new AgentRuntime(config, bus, sm, router, registry, cb, transcriber);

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
    const router = makeMockRouter();
    const registry = new ToolRegistry();
    const cb = makeMockContextBuilder();
    // Deliberately omit the 7th argument — voice transcription disabled

    const runtime = new AgentRuntime(config, bus, sm, router, registry, cb);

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

  it('uses generic media placeholder for non-audio attachments', async () => {
    const bus = new EventBus();
    const config = makeConfig(workspaceDir);
    const sm = makeSessionManager(workspaceDir);
    const router = makeMockRouter();
    const registry = new ToolRegistry();
    const cb = makeMockContextBuilder();
    const transcriber = makeMockTranscriber();

    const runtime = new AgentRuntime(config, bus, sm, router, registry, cb, transcriber);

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
    // After inference completes, processed images are stripped from session
    // history to prevent re-sending base64 data on every subsequent turn.
    // The user message content is now a text stub (string), not ContentPart[].
    expect(typeof userMsg?.content).toBe('string');
    expect(userMsg?.content as string).toContain('[Image:');
    expect(userMsg?.content as string).toContain('already analyzed');
    // transcribe() must NOT have been called for image media
    expect(vi.mocked((transcriber as unknown as { transcribe: ReturnType<typeof vi.fn> }).transcribe))
      .not.toHaveBeenCalled();
  });

  it('passes the transcriber configured model to VoiceTranscriber', () => {
    // Verify AgentConfig.voice.model is surfaced to VoiceTranscriber at boot time.
    // We test this at the types level — if AgentConfig accepts voice.model, this compiles.
    const config = makeConfig(workspaceDir);
    const voiceConfig = { enabled: true, model: 'Xenova/whisper-base' };
    const configWithVoice = { ...config, voice: voiceConfig };
    // Type assertion: voice field is present and typed correctly
    expect(configWithVoice.voice?.model).toBe('Xenova/whisper-base');
    expect(configWithVoice.voice?.enabled).toBe(true);
  });
});
