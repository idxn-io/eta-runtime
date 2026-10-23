/**
 * src/scheduler/__tests__/scheduler.test.ts
 *
 * Tests for the Scheduler engine — tick loop, job execution, heartbeat, delivery.
 *
 * Strategy:
 * - Use fake timers (vi.useFakeTimers) for tick loop control
 * - Mock all external deps (ModelRouter, SessionManager, etc.) via vi.fn()
 * - Test the observable side effects: job runs recorded, session messages added,
 *   events emitted, jobs disabled after one-shot
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { EventBus } from '../../core/event-bus.js';
import { SchedulerFiredEvent, MessageSendEvent } from '../../core/event-types.js';
import { JobStore } from '../job-store.js';
import { Scheduler } from '../scheduler.js';
import type { SessionManager } from '../../sessions/index.js';
import type { ContextBuilder } from '../../runtime/context-builder.js';
import type { AgentConfig } from '../../runtime/types.js';
import type { OperationExecutor } from '../../operations/index.js';
import type { CronJobDefinition, SchedulerConfig } from '../types.js';

// ─── Minimal mocks ─────────────────────────────────────────────────────────────

function makeMocks() {
  const sessionManager = {
    getOrCreate: vi.fn().mockReturnValue({ messages: [{ role: 'system' }] }),
    addMessage: vi.fn().mockReturnValue({ id: 'msg-1', timestamp: Date.now() }),
    getHistory: vi.fn().mockReturnValue([{ role: 'system', content: 'sys' }]),
    shouldCompact: vi.fn().mockReturnValue(false),
    compact: vi.fn().mockResolvedValue(undefined),
    getTokenBudget: vi.fn().mockReturnValue({ used: 0, limit: 200000, remaining: 200000 }),
    updateTokenUsage: vi.fn(),
  };

  const contextBuilder = {
    buildSystemPrompt: vi.fn().mockResolvedValue('System prompt'),
    buildRuntimeContext: vi.fn().mockReturnValue('Runtime context'),
  };

  const agentConfig = {
    id: 'test-agent',
    name: 'Test Agent',
    model: 'test-model',
    fallbacks: [],
    contextWindow: 200_000,
    compactionThreshold: 0.8,
    maxToolIterations: 25,
    workspaceDir: '/tmp/workspace',
    sessionsDir: '/tmp/sessions',
    persona: {
      contextFiles: [],
      memoryFiles: 'auto' as const,
      longTermMemory: false,
    },
    channels: [],
    providers: [{ id: 'test', type: 'openai-compat' as const, apiKey: 'test' }],
    aliases: {},
  };

  /** Mock executor — submit returns a canned OperationResult */
  const executor = {
    submit: vi.fn().mockResolvedValue({
      operationId: 'op-test-001',
      sessionKey: 'test:session',
      response: 'Agent response.',
      status: 'complete',
      durationMs: 100,
    }),
    submitChain: vi.fn().mockResolvedValue({
      chainId: 'chain-001',
      steps: [],
      status: 'complete',
    }),
    shutdown: vi.fn(),
    getStats: vi.fn().mockReturnValue({ activeCount: 0, maxConcurrent: 4, totalQueued: 0, sessionCount: 0 }),
  };

  return { sessionManager, contextBuilder, agentConfig, executor };
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

function tempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'uorch-scheduler-test-'));
}

function makeJob(overrides: Partial<CronJobDefinition> = {}): CronJobDefinition {
  return {
    id: 'test-job',
    name: 'Test Job',
    schedule: { kind: 'every', everyMs: 60_000 },
    payload: { kind: 'systemEvent', text: 'heartbeat check' },
    delivery: { mode: 'none' },
    sessionTarget: 'main',
    enabled: true,
    createdAt: Date.now(),
    mainSessionKey: 'main:telegram:12345',
    ...overrides,
  };
}

function makeScheduler(
  store: JobStore,
  bus: EventBus,
  mocks: ReturnType<typeof makeMocks>,
  config: Partial<SchedulerConfig> = {},
): Scheduler {
  return new Scheduler(
    store,
    bus,
    mocks.sessionManager as unknown as SessionManager,
    mocks.contextBuilder as unknown as ContextBuilder,
    mocks.agentConfig as unknown as AgentConfig,
    {
      schedulerDir: '/tmp/sched',
      tickIntervalMs: 15_000,
      mainSessionKey: 'main:telegram:12345',
      ...config,
    },
    mocks.executor as unknown as OperationExecutor,
  );
}

// ─── Tests ────────────────────────────────────────────────────────────────────

describe('Scheduler', () => {
  let dir: string;
  let store: JobStore;
  let bus: EventBus;

  beforeEach(() => {
    dir = tempDir();
    store = new JobStore(dir);
    bus = new EventBus();
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  // ─── Tick loop ───────────────────────────────────────────────────────────

  it('fires a due job on tick', async () => {
    const mocks = makeMocks();
    const scheduler = makeScheduler(store, bus, mocks);
    const firedIds: string[] = [];

    // Subscribe to SchedulerFiredEvent to observe firing
    bus.subscribe(SchedulerFiredEvent, (ev) => {
      firedIds.push(ev.jobId);
    });

    // Add a job that's due now
    const job = makeJob({ nextRunAt: Date.now() - 1000 });
    store.add(job);

    scheduler.start();

    // Let the immediate async tick complete (advance 100ms, no new ticks fire)
    await vi.advanceTimersByTimeAsync(100);
    scheduler.stop(); // clear the setInterval

    expect(firedIds).toContain('test-job');
  });

  it('schedules and fires a job added after start() (cron_add path)', async () => {
    const mocks = makeMocks();
    const scheduler = makeScheduler(store, bus, mocks, { tickIntervalMs: 1_000 });
    const firedIds: string[] = [];
    bus.subscribe(SchedulerFiredEvent, (ev) => {
      firedIds.push(ev.jobId);
    });

    scheduler.start();
    await vi.advanceTimersByTimeAsync(10);

    // Added at runtime with no nextRunAt — exactly what cron_add does
    store.add(makeJob({ id: 'late-job', schedule: { kind: 'every', everyMs: 5_000 } }));

    await vi.advanceTimersByTimeAsync(1_500);
    expect(store.get('late-job')?.nextRunAt).toBeDefined();

    await vi.advanceTimersByTimeAsync(6_000);
    scheduler.stop();
    expect(firedIds).toContain('late-job');
  });

  it('does not fire a non-due job', async () => {
    const mocks = makeMocks();
    const scheduler = makeScheduler(store, bus, mocks);
    const firedIds: string[] = [];

    bus.subscribe(SchedulerFiredEvent, (ev) => {
      firedIds.push(ev.jobId);
    });

    // Add a job due in the future
    const job = makeJob({ nextRunAt: Date.now() + 999_999 });
    store.add(job);

    scheduler.start();
    await vi.advanceTimersByTimeAsync(100);
    scheduler.stop(); // clear the setInterval

    expect(firedIds).not.toContain('test-job');
  });

  it('skips disabled jobs', async () => {
    const mocks = makeMocks();
    const scheduler = makeScheduler(store, bus, mocks);
    const firedIds: string[] = [];

    bus.subscribe(SchedulerFiredEvent, (ev) => {
      firedIds.push(ev.jobId);
    });

    const job = makeJob({ enabled: false, nextRunAt: Date.now() - 1000 });
    store.add(job);

    scheduler.start();
    await vi.advanceTimersByTimeAsync(100);
    scheduler.stop(); // clear the setInterval

    expect(firedIds).not.toContain('test-job');
  });

  // ─── One-shot jobs ───────────────────────────────────────────────────────

  it('disables one-shot job after firing', async () => {
    const mocks = makeMocks();
    const scheduler = makeScheduler(store, bus, mocks);

    const at = new Date(Date.now() - 1000).toISOString(); // past
    const job = makeJob({
      id: 'one-shot',
      schedule: { kind: 'at', at },
      nextRunAt: Date.now() - 1000,
    });
    store.add(job);

    await scheduler.forceRun('one-shot');

    const updated = store.get('one-shot');
    expect(updated!.enabled).toBe(false);
  });

  // ─── every schedule ──────────────────────────────────────────────────────

  it('calculates correct nextRunAt for every schedule', async () => {
    const mocks = makeMocks();
    const scheduler = makeScheduler(store, bus, mocks);
    const everyMs = 60_000;
    const now = Date.now();

    const job = makeJob({
      schedule: { kind: 'every', everyMs },
      nextRunAt: now - 1000, // due
    });
    store.add(job);

    await scheduler.forceRun('test-job');

    const updated = store.get('test-job');
    // nextRunAt should be approximately now + everyMs
    expect(updated!.nextRunAt).toBeGreaterThan(now);
    expect(updated!.nextRunAt!).toBeLessThanOrEqual(now + everyMs + 5000);
  });

  // ─── systemEvent payload ─────────────────────────────────────────────────

  it('systemEvent submits operation with existing session mode', async () => {
    const mocks = makeMocks();
    const scheduler = makeScheduler(store, bus, mocks);
    // Session exists with messages
    mocks.sessionManager.getOrCreate.mockReturnValue({ messages: [{ role: 'system', content: 'sys' }] });

    const job = makeJob({
      payload: { kind: 'systemEvent', text: 'check in' },
    });
    store.add(job);

    const run = await scheduler.forceRun('test-job');

    expect(run.status).toBe('success');
    // Verify executor.submit was called with the right descriptor
    expect(mocks.executor.submit).toHaveBeenCalledTimes(1);
    const descriptor = mocks.executor.submit.mock.calls[0]![0];
    expect(descriptor.source).toBe('scheduler');
    expect(descriptor.session).toEqual({ mode: 'existing', key: 'main:telegram:12345' });
    expect(descriptor.message).toBe('check in');
  });

  // ─── agentTurn payload ───────────────────────────────────────────────────

  it('agentTurn submits isolated operation with cron prefix', async () => {
    const mocks = makeMocks();
    const scheduler = makeScheduler(store, bus, mocks);

    const job = makeJob({
      id: 'at-job',
      payload: { kind: 'agentTurn', message: 'Do a task' },
      sessionTarget: 'isolated',
    });
    store.add(job);

    const run = await scheduler.forceRun('at-job');

    expect(run.status).toBe('success');

    // Verify executor.submit was called with isolated mode and cron prefix
    expect(mocks.executor.submit).toHaveBeenCalledTimes(1);
    const descriptor = mocks.executor.submit.mock.calls[0]![0];
    expect(descriptor.source).toBe('scheduler');
    expect(descriptor.session.mode).toBe('isolated');
    expect(descriptor.session.prefix).toBe('cron:at-job');
    expect(descriptor.message).toBe('Do a task');
  });

  // ─── Delivery ─────────────────────────────────────────────────────────────

  it('announce delivery emits MessageSendEvent', async () => {
    const mocks = makeMocks();
    const scheduler = makeScheduler(store, bus, mocks);

    const sentMessages: MessageSendEvent[] = [];
    bus.subscribe(MessageSendEvent, (ev) => {
      sentMessages.push(ev);
    });

    const job = makeJob({
      id: 'deliver-job',
      payload: { kind: 'agentTurn', message: 'Run and report' },
      delivery: { mode: 'announce', channel: 'telegram', to: '12345' },
      sessionTarget: 'isolated',
    });
    store.add(job);

    mocks.sessionManager.getOrCreate.mockReturnValue({ messages: [] });
    const run = await scheduler.forceRun('deliver-job');

    expect(run.status).toBe('success');
    expect(sentMessages.length).toBeGreaterThan(0);
    expect(sentMessages[0]!.channel).toBe('telegram');
    expect(sentMessages[0]!.userId).toBe('12345');
  });

  it('no delivery when mode is none', async () => {
    const mocks = makeMocks();
    const scheduler = makeScheduler(store, bus, mocks);

    const sentMessages: MessageSendEvent[] = [];
    bus.subscribe(MessageSendEvent, (ev) => {
      sentMessages.push(ev);
    });

    const job = makeJob({
      payload: { kind: 'systemEvent', text: 'silent check' },
      delivery: { mode: 'none' },
    });
    store.add(job);

    await scheduler.forceRun('test-job');
    expect(sentMessages).toHaveLength(0);
  });

  // ─── Failure isolation ───────────────────────────────────────────────────

  it('records failed run when inference throws', async () => {
    const mocks = makeMocks();
    mocks.executor.submit.mockRejectedValue(new Error('provider down'));
    const scheduler = makeScheduler(store, bus, mocks);

    const job = makeJob({
      payload: { kind: 'agentTurn', message: 'fail me' },
      sessionTarget: 'isolated',
    });
    store.add(job);

    mocks.sessionManager.getOrCreate.mockReturnValue({ messages: [] });

    const run = await scheduler.forceRun('test-job');

    expect(run.status).toBe('failed');
    expect(run.error).toContain('provider down');

    const runs = store.getRuns('test-job');
    expect(runs[0]!.status).toBe('failed');
  });

  // ─── forceRun ─────────────────────────────────────────────────────────────

  it('forceRun works for a job regardless of nextRunAt', async () => {
    const mocks = makeMocks();
    const scheduler = makeScheduler(store, bus, mocks);

    // Job is due far in the future
    const job = makeJob({ nextRunAt: Date.now() + 9_999_999 });
    store.add(job);

    const run = await scheduler.forceRun('test-job');
    expect(run.status).toBe('success');
  });

  it('forceRun throws for unknown job', async () => {
    const mocks = makeMocks();
    const scheduler = makeScheduler(store, bus, mocks);

    await expect(scheduler.forceRun('nonexistent')).rejects.toThrow(/not found/);
  });

  // ─── SchedulerFiredEvent ──────────────────────────────────────────────────

  it('emits SchedulerFiredEvent with jobId', async () => {
    const mocks = makeMocks();
    const scheduler = makeScheduler(store, bus, mocks);
    const events: SchedulerFiredEvent[] = [];

    bus.subscribe(SchedulerFiredEvent, (ev) => { events.push(ev); });

    store.add(makeJob());
    await scheduler.forceRun('test-job');

    expect(events).toHaveLength(1);
    expect(events[0]!.jobId).toBe('test-job');
  });

  // ─── stop() ──────────────────────────────────────────────────────────────

  it('stop() prevents further ticks', async () => {
    const mocks = makeMocks();
    const scheduler = makeScheduler(store, bus, mocks);
    const firedIds: string[] = [];

    bus.subscribe(SchedulerFiredEvent, (ev) => { firedIds.push(ev.jobId); });

    // Add a job that's due in 20s (after one tick interval of 15s)
    const job = makeJob({ nextRunAt: Date.now() + 20_000 });
    store.add(job);

    scheduler.start();
    scheduler.stop(); // stop before any tick fires the job

    // Advance past when the job would be due
    await vi.advanceTimersByTimeAsync(30_000);

    // Job should NOT have fired because scheduler was stopped
    expect(firedIds).not.toContain('test-job');
  });
});
