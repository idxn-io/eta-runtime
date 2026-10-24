/**
 * src/subagents/__tests__/manager.test.ts
 *
 * Tests for SubAgentManager — sub-agent lifecycle (spawn, list, kill, get, send).
 *
 * Phase 3 migration: mocks OperationExecutor instead of ModelRouter/ToolRegistry.
 * The manager no longer creates InferenceLoop instances — it submits operations
 * to the executor. Tests verify lifecycle state machine, not inference quality.
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { EventBus } from '../../core/event-bus.js';
import { SubAgentManager } from '../manager.js';
import type { SessionManager } from '../../sessions/index.js';
import type { ContextBuilder } from '../../runtime/context-builder.js';
import type { OperationExecutor } from '../../operations/index.js';
import type { OperationResult, OperationDescriptor } from '../../operations/types.js';
import type { AgentConfig } from '../../runtime/types.js';
import { IterationLimitError } from '../../tools/index.js';

// ─── Mock Factories ────────────────────────────────────────────────────────────

/** Build a mock SessionManager with a simple in-memory message store */
function makeMockSessionManager(): SessionManager {
  const sessions = new Map<string, Array<{ role: string; content: string }>>();

  return {
    getOrCreate: vi.fn().mockImplementation((key: string) => {
      if (!sessions.has(key)) sessions.set(key, []);
      return { messages: sessions.get(key)!, metadata: { messageCount: 0 } };
    }),
    addMessage: vi.fn().mockImplementation((key: string, msg: { role: string; content: string }) => {
      if (!sessions.has(key)) sessions.set(key, []);
      sessions.get(key)!.push(msg);
      return { id: 'msg-1', timestamp: Date.now() };
    }),
    getHistory: vi.fn().mockImplementation((key: string) => sessions.get(key) ?? []),
    shouldCompact: vi.fn().mockReturnValue(false),
    compact: vi.fn().mockResolvedValue(undefined),
    getTokenBudget: vi.fn().mockReturnValue({ used: 0, limit: 200_000, remaining: 200_000 }),
    updateTokenUsage: vi.fn(),
    stripProcessedImages: vi.fn(),
    archive: vi.fn(),
  } as unknown as SessionManager;
}

function makeMockContextBuilder(): ContextBuilder {
  return {
    buildSystemPrompt: vi.fn().mockResolvedValue('You are a sub-agent. Complete the task.'),
    buildRuntimeContext: vi.fn().mockReturnValue('Runtime context'),
  } as unknown as ContextBuilder;
}

/**
 * Build a mock OperationExecutor.
 *
 * Default: submit() resolves immediately with a successful result.
 * Override `submitImpl` to control timing (e.g. never-resolving for hanging tests).
 */
function makeMockExecutor(
  submitImpl?: (desc: OperationDescriptor) => Promise<OperationResult>,
): OperationExecutor {
  const defaultSubmit = vi.fn().mockImplementation(
    async (desc: OperationDescriptor): Promise<OperationResult> => {
      return {
        operationId: 'op-' + Math.random().toString(36).slice(2, 8),
        sessionKey: typeof desc.session === 'object' && 'key' in desc.session
          ? desc.session.key
          : 'test-session',
        response: 'Sub-agent task complete.',
        status: 'complete' as const,
        durationMs: 50,
      };
    },
  );

  return {
    submit: submitImpl ? vi.fn().mockImplementation(submitImpl) : defaultSubmit,
    submitChain: vi.fn(),
    shutdown: vi.fn(),
  } as unknown as OperationExecutor;
}

const baseAgentConfig: AgentConfig = {
  id: 'test-agent',
  name: 'Test Agent',
  model: 'test-model',
  fallbacks: [],
  contextWindow: 200_000,
  compactionThreshold: 0.8,
  maxToolIterations: 25,
  workspaceDir: '/tmp/test-workspace',
  sessionsDir: '/tmp/test-sessions',
  persona: {
    contextFiles: [],
    memoryFiles: 'auto',
    longTermMemory: false,
  },
  channels: [],
  providers: [],
  aliases: {},
};

function makeManager(
  overrides: {
    sessionManager?: SessionManager;
    contextBuilder?: ContextBuilder;
    executor?: OperationExecutor;
  } = {},
) {
  const bus = new EventBus();
  const sessionManager = overrides.sessionManager ?? makeMockSessionManager();
  const contextBuilder = overrides.contextBuilder ?? makeMockContextBuilder();
  const executor = overrides.executor ?? makeMockExecutor();

  const manager = new SubAgentManager(
    bus,
    sessionManager,
    contextBuilder,
    { ...baseAgentConfig, workspaceDir: baseAgentConfig.workspaceDir },
    () => null,
  );

  // Late-bind executor (mirrors boot sequence)
  manager.setExecutor(executor);

  return { manager, bus, sessionManager, contextBuilder, executor };
}

// ─── Tests ────────────────────────────────────────────────────────────────────

describe('SubAgentManager', () => {
  // ── spawn() ────────────────────────────────────────────────────────────────

  describe('spawn()', () => {
    it('returns runId and sessionKey immediately', async () => {
      const { manager } = makeManager();

      const result = await manager.spawn({
        label: 'Test task',
        task: 'Do something useful.',
        parentSessionKey: 'main:telegram:123',
      });

      expect(result.runId).toBeTruthy();
      expect(result.sessionKey).toBe(`subagent:${result.runId}`);
    });

    it('registers the run with status "running" immediately after spawn()', async () => {
      const { manager } = makeManager();

      const { runId } = await manager.spawn({
        label: 'Quick task',
        task: 'Finish this.',
        parentSessionKey: 'main:telegram:123',
      });

      const run = manager.get(runId);
      expect(run).toBeDefined();
      expect(run!.label).toBe('Quick task');
      expect(run!.task).toBe('Finish this.');
      // Status is 'running' immediately (the async work hasn't completed yet)
      expect(run!.status).toBe('running');
    });

    it('uses the agent default model when no model override is specified', async () => {
      const { manager } = makeManager();

      const { runId } = await manager.spawn({
        label: 'Task',
        task: 'Work.',
        parentSessionKey: 'main:telegram:123',
      });

      const run = manager.get(runId);
      expect(run!.model).toBe(baseAgentConfig.model);
    });

    it('uses the specified model override', async () => {
      const { manager } = makeManager();

      const { runId } = await manager.spawn({
        label: 'Task',
        task: 'Work.',
        parentSessionKey: 'main:telegram:123',
        model: 'custom-model',
      });

      const run = manager.get(runId);
      expect(run!.model).toBe('custom-model');
    });

    it('completes the run and sets status to "done" after inference', async () => {
      const { manager } = makeManager();

      const { runId } = await manager.spawn({
        label: 'Async task',
        task: 'Complete this task.',
        parentSessionKey: 'main:telegram:123',
      });

      // Wait for the async inference to complete
      await vi.waitFor(
        () => {
          const run = manager.get(runId);
          expect(run?.status).not.toBe('running');
        },
        { timeout: 5000 },
      );

      const run = manager.get(runId);
      expect(run!.status).toBe('done');
      expect(run!.result).toBe('Sub-agent task complete.');
      expect(run!.endedAt).toBeDefined();
    });

    it('announces result to parent session on completion via bus event', async () => {
      const { manager, bus } = makeManager();

      // Track MessageSendEvent emissions
      const sentEvents: any[] = [];
      const { MessageSendEvent: MSE } = await import('../../core/event-types.js');
      bus.subscribe(MSE, (evt: any) => { sentEvents.push(evt); });

      const { runId } = await manager.spawn({
        label: 'Announce test',
        task: 'Do the thing.',
        parentSessionKey: 'main:telegram:555',
      });

      await vi.waitFor(
        () => {
          const run = manager.get(runId);
          expect(run?.status).not.toBe('running');
        },
        { timeout: 5000 },
      );

      // Check that a MessageSendEvent was emitted targeting the parent
      const announcement = sentEvents.find(
        (evt) => evt.userId === '555' && evt.channel === 'telegram',
      );
      expect(announcement).toBeDefined();
      expect(announcement.content).toContain('Announce test');
    });

    describe('context ceiling auto-resume', () => {
      function ceilingExecutor(ceilingCalls: number) {
        let n = 0;
        return makeMockExecutor(async (desc) => {
          const key = (desc.session as any).key;
          if (String(key).startsWith('subagent:')) {
            n++;
            if (n <= ceilingCalls) {
              desc.onContextCeiling?.();
              return { operationId: 'op', sessionKey: key, response: `handoff ${n}`, status: 'complete' as const, durationMs: 1 };
            }
            return { operationId: 'op', sessionKey: key, response: 'final report', status: 'complete' as const, durationMs: 1 };
          }
          return { operationId: 'op', sessionKey: key, response: 'ok', status: 'complete' as const, durationMs: 1 };
        });
      }
      const subCalls = (ex: any) => ex.submit.mock.calls.map((c: any[]) => c[0])
        .filter((d: any) => String(d.session?.key).startsWith('subagent:'));

      it('resumes after a ceiling summary and reports the real final result', async () => {
        delete process.env.ETA_SUBAGENT_MAX_CEILING_RESUMES;
        const executor = ceilingExecutor(2);
        const { manager } = makeManager({ executor });
        const { runId } = await manager.spawn({ label: 'Big', task: 'Research.', parentSessionKey: 'main:telegram:1' });
        await vi.waitFor(() => expect(manager.get(runId)?.status).toBe('done'), { timeout: 5000 });
        const calls = subCalls(executor);
        expect(calls).toHaveLength(3);
        expect(calls[0].message).toBe('Research.');
        expect(calls[1].message).toContain('resumed');
        expect(calls[1].contextCeilingInstructions).toContain('HANDOFF');
        expect(manager.get(runId)!.result).toBe('final report');
        expect(manager.get(runId)!.ceilingResumes).toBe(2);
      });

      it('stops at the resume cap and labels the result as a handoff', async () => {
        process.env.ETA_SUBAGENT_MAX_CEILING_RESUMES = '2';
        const executor = ceilingExecutor(99);
        const { manager } = makeManager({ executor });
        const { runId } = await manager.spawn({ label: 'Huge', task: 'Go.', parentSessionKey: 'main:telegram:1' });
        await vi.waitFor(() => expect(manager.get(runId)?.status).toBe('done'), { timeout: 5000 });
        expect(subCalls(executor)).toHaveLength(3);
        expect(manager.get(runId)!.result).toContain('handoff, not a final report');
        delete process.env.ETA_SUBAGENT_MAX_CEILING_RESUMES;
      });

      it('does not resume when the ceiling never fires', async () => {
        const executor = ceilingExecutor(0);
        const { manager } = makeManager({ executor });
        const { runId } = await manager.spawn({ label: 'Small', task: 'Go.', parentSessionKey: 'main:telegram:1' });
        await vi.waitFor(() => expect(manager.get(runId)?.status).toBe('done'), { timeout: 5000 });
        expect(subCalls(executor)).toHaveLength(1);
        expect(manager.get(runId)!.ceilingResumes).toBeUndefined();
      });
    });

    describe('parent wake on completion', () => {
      async function setup(opts: { parentFails?: boolean; env?: string } = {}) {
        if (opts.env) process.env.ETA_SUBAGENT_ANNOUNCE = opts.env;
        else delete process.env.ETA_SUBAGENT_ANNOUNCE;
        const parentKey = 'main:telegram:777';
        const executor = makeMockExecutor(async (desc) => {
          const key = (desc.session as any).key ?? 'x';
          if (key === parentKey && opts.parentFails) throw new Error('parent busy');
          return { operationId: 'op', sessionKey: key, response: 'Sub-agent task complete.', status: 'complete' as const, durationMs: 1 };
        });
        const sessionManager = makeMockSessionManager();
        sessionManager.addMessage(parentKey, { role: 'system', content: 'parent' } as any);
        const { manager, bus } = makeManager({ executor, sessionManager });
        const sent: any[] = [];
        const { MessageSendEvent: MSE } = await import('../../core/event-types.js');
        bus.subscribe(MSE, (e: any) => { sent.push(e); });
        const { runId } = await manager.spawn({ label: 'Wake test', task: 'Do it.', parentSessionKey: parentKey });
        await vi.waitFor(() => expect(manager.get(runId)?.status).not.toBe('running'), { timeout: 5000 });
        await new Promise((r) => setTimeout(r, 10));
        const parentCalls = (executor.submit as any).mock.calls
          .map((c: any[]) => c[0]).filter((d: any) => d.session?.key === parentKey);
        return { parentCalls, sent, runId };
      }

      it('submits the result into the existing parent session instead of a raw post', async () => {
        const { parentCalls, sent, runId } = await setup();
        expect(parentCalls).toHaveLength(1);
        const d = parentCalls[0];
        expect(d.session).toEqual({ mode: 'existing', key: 'main:telegram:777' });
        expect(d.source).toBe('subagent');
        expect(d.delivery).toEqual({ mode: 'channel', channel: 'telegram', target: '777' });
        expect(d.message).toContain('Wake test');
        expect(d.message).toContain(runId);
        expect(d.metadata.subagentAnnounce).toBe(true);
        expect(sent).toHaveLength(0);
      });

      it('falls back to the raw channel post when the parent wake fails', async () => {
        const { parentCalls, sent } = await setup({ parentFails: true });
        expect(parentCalls).toHaveLength(1);
        await vi.waitFor(() => expect(sent).toHaveLength(1));
        expect(sent[0].content).toContain('Wake test');
      });

      it("ETA_SUBAGENT_ANNOUNCE=post keeps the legacy raw post and doesn't wake", async () => {
        const { parentCalls, sent } = await setup({ env: 'post' });
        expect(parentCalls).toHaveLength(0);
        expect(sent).toHaveLength(1);
        delete process.env.ETA_SUBAGENT_ANNOUNCE;
      });

      it('ETA_SUBAGENT_ANNOUNCE=both wakes and posts', async () => {
        const { parentCalls, sent } = await setup({ env: 'both' });
        expect(parentCalls).toHaveLength(1);
        expect(sent).toHaveLength(1);
        delete process.env.ETA_SUBAGENT_ANNOUNCE;
      });
    });

    it('injects system prompt into sub-agent session', async () => {
      const sessionManager = makeMockSessionManager();
      const contextBuilder = makeMockContextBuilder();
      const { manager } = makeManager({ sessionManager, contextBuilder });

      const { runId } = await manager.spawn({
        label: 'Prompt test',
        task: 'Task.',
        parentSessionKey: 'main:telegram:123',
      });

      await vi.waitFor(
        () => expect(manager.get(runId)?.status).toBe('done'),
        { timeout: 5000 },
      );

      expect(contextBuilder.buildSystemPrompt).toHaveBeenCalled();
    });

    it('submits operation to executor with correct descriptor shape', async () => {
      const executor = makeMockExecutor();
      const { manager } = makeManager({ executor });

      const { runId } = await manager.spawn({
        label: 'Descriptor test',
        task: 'Check the descriptor.',
        parentSessionKey: 'main:telegram:123',
      });

      await vi.waitFor(
        () => expect(manager.get(runId)?.status).toBe('done'),
        { timeout: 5000 },
      );

      expect(executor.submit).toHaveBeenCalledTimes(1);
      const descriptor = (executor.submit as any).mock.calls[0][0];
      expect(descriptor.source).toBe('subagent');
      expect(descriptor.label).toContain('spawn:');
      expect(descriptor.session.mode).toBe('existing');
      expect(descriptor.session.key).toBe(`subagent:${runId}`);
      expect(descriptor.message).toBe('Check the descriptor.');
      expect(descriptor.delivery.mode).toBe('return');
      expect(descriptor.cleanup.mode).toBe('keep');
    });

    it('rejects spawn() when MAX_CONCURRENT (10) sub-agents are running', async () => {
      // Create an executor that never resolves (simulates long-running tasks)
      const hangingExecutor = makeMockExecutor(
        () => new Promise(() => {}), // never resolves
      );

      const { manager } = makeManager({ executor: hangingExecutor });

      // Spawn 10 sub-agents
      for (let i = 0; i < 10; i++) {
        await manager.spawn({
          label: `Task ${i}`,
          task: `Task ${i}`,
          parentSessionKey: 'main:telegram:123',
        });
      }

      // 11th should throw
      await expect(
        manager.spawn({
          label: 'Overflow task',
          task: 'Too many.',
          parentSessionKey: 'main:telegram:123',
        }),
      ).rejects.toThrow(/concurrency limit/i);
    });

    it('marks run as failed on executor error', async () => {
      const errorExecutor = makeMockExecutor(
        async () => { throw new Error('API rate limit exceeded'); },
      );

      const { manager } = makeManager({ executor: errorExecutor });

      const { runId } = await manager.spawn({
        label: 'Failing task',
        task: 'This will fail.',
        parentSessionKey: 'main:telegram:123',
      });

      await vi.waitFor(
        () => {
          const run = manager.get(runId);
          expect(run?.status).not.toBe('running');
        },
        { timeout: 5000 },
      );

      const run = manager.get(runId);
      expect(run!.status).toBe('failed');
      expect(run!.error).toContain('API rate limit exceeded');
    });

    it('marks run as timeout when timeoutSeconds is exceeded', async () => {
      const hangingExecutor = makeMockExecutor(
        () => new Promise(() => {}), // never resolves
      );

      const { manager } = makeManager({ executor: hangingExecutor });

      const { runId } = await manager.spawn({
        label: 'Timeout task',
        task: 'This will time out.',
        parentSessionKey: 'main:telegram:123',
        timeoutSeconds: 0.05, // 50ms for fast tests
      });

      await vi.waitFor(
        () => {
          const run = manager.get(runId);
          expect(run?.status).not.toBe('running');
        },
        { timeout: 5000 },
      );

      const run = manager.get(runId);
      expect(run!.status).toBe('timeout');
    });

    it('passes noTools as tools:false to the executor descriptor', async () => {
      const executor = makeMockExecutor();
      const { manager } = makeManager({ executor });

      const { runId } = await manager.spawn({
        label: 'No tools test',
        task: 'Pure inference.',
        parentSessionKey: 'main:telegram:123',
        noTools: true,
      });

      await vi.waitFor(
        () => expect(manager.get(runId)?.status).toBe('done'),
        { timeout: 5000 },
      );

      const descriptor = (executor.submit as any).mock.calls[0][0];
      expect(descriptor.tools).toBe(false);
    });
  });

  // ── list() ────────────────────────────────────────────────────────────────

  describe('list()', () => {
    it('returns empty array when no sub-agents have been spawned', () => {
      const { manager } = makeManager();
      expect(manager.list()).toEqual([]);
    });

    it('lists runs by parent session key', async () => {
      const hangingExecutor = makeMockExecutor(
        () => new Promise(() => {}),
      );

      const { manager } = makeManager({ executor: hangingExecutor });

      await manager.spawn({
        label: 'Task A',
        task: 'Task A',
        parentSessionKey: 'main:telegram:AAA',
      });

      await manager.spawn({
        label: 'Task B',
        task: 'Task B',
        parentSessionKey: 'main:telegram:BBB',
      });

      const forA = manager.list({ parentSessionKey: 'main:telegram:AAA' });
      expect(forA).toHaveLength(1);
      expect(forA[0]!.label).toBe('Task A');
    });

    it('filters runs by status', async () => {
      const { manager } = makeManager();

      const { runId } = await manager.spawn({
        label: 'To be killed',
        task: 'Kill me.',
        parentSessionKey: 'main:telegram:123',
      });

      manager.kill(runId);

      const running = manager.list({ status: 'running' });
      expect(running.every((r) => r.status === 'running')).toBe(true);

      const killed = manager.list({ status: 'killed' });
      expect(killed.some((r) => r.runId === runId)).toBe(true);
    });
  });

  // ── get() ──────────────────────────────────────────────────────────────────

  describe('get()', () => {
    it('retrieves run by runId', async () => {
      const { manager } = makeManager();

      const { runId } = await manager.spawn({
        label: 'Get test',
        task: 'Task.',
        parentSessionKey: 'main:telegram:123',
      });

      const run = manager.get(runId);
      expect(run).toBeDefined();
      expect(run!.runId).toBe(runId);
    });

    it('retrieves run by sessionKey', async () => {
      const { manager } = makeManager();

      const { runId, sessionKey } = await manager.spawn({
        label: 'SessionKey test',
        task: 'Task.',
        parentSessionKey: 'main:telegram:123',
      });

      const run = manager.get(sessionKey);
      expect(run).toBeDefined();
      expect(run!.runId).toBe(runId);
    });

    it('returns undefined for unknown target', () => {
      const { manager } = makeManager();
      expect(manager.get('nonexistent')).toBeUndefined();
    });
  });

  // ── kill() ────────────────────────────────────────────────────────────────

  describe('kill()', () => {
    it('returns true and sets status to "killed" for a running sub-agent', async () => {
      const hangingExecutor = makeMockExecutor(
        () => new Promise(() => {}),
      );

      const { manager } = makeManager({ executor: hangingExecutor });

      const { runId } = await manager.spawn({
        label: 'Kill target',
        task: 'Task.',
        parentSessionKey: 'main:telegram:123',
      });

      const result = manager.kill(runId);

      expect(result).toBe(true);
      expect(manager.get(runId)!.status).toBe('killed');
      expect(manager.get(runId)!.endedAt).toBeDefined();
    });

    it('returns false for a non-existent target', () => {
      const { manager } = makeManager();
      expect(manager.kill('does-not-exist')).toBe(false);
    });

    it('returns false for an already-completed run', async () => {
      const { manager } = makeManager();

      const { runId } = await manager.spawn({
        label: 'Done task',
        task: 'Task.',
        parentSessionKey: 'main:telegram:123',
      });

      // Wait for completion
      await vi.waitFor(
        () => expect(manager.get(runId)?.status).toBe('done'),
        { timeout: 5000 },
      );

      // Killing a completed run should return false
      expect(manager.kill(runId)).toBe(false);
    });

    it('can kill by sessionKey', async () => {
      const hangingExecutor = makeMockExecutor(
        () => new Promise(() => {}),
      );

      const { manager } = makeManager({ executor: hangingExecutor });

      const { sessionKey } = await manager.spawn({
        label: 'Kill by SK',
        task: 'Task.',
        parentSessionKey: 'main:telegram:123',
      });

      expect(manager.kill(sessionKey)).toBe(true);
    });
  });

  // ── send() ────────────────────────────────────────────────────────────────

  describe('send()', () => {
    it('throws for a non-existent sub-agent', async () => {
      const { manager } = makeManager();

      await expect(
        manager.send('does-not-exist', 'hello'),
      ).rejects.toThrow(/not found/i);
    });

    it('throws for a non-running sub-agent', async () => {
      const { manager } = makeManager();

      const { runId } = await manager.spawn({
        label: 'Done',
        task: 'Task.',
        parentSessionKey: 'main:telegram:123',
      });

      // Wait for completion
      await vi.waitFor(
        () => expect(manager.get(runId)?.status).toBe('done'),
        { timeout: 5000 },
      );

      await expect(
        manager.send(runId, 'correction'),
      ).rejects.toThrow(/not running/i);
    });

    it('submits send operation to executor with existing mode', async () => {
      // Use a hanging executor for spawn so the agent stays "running"
      let sendResolve: ((v: OperationResult) => void) | null = null;
      let callCount = 0;

      const executor = makeMockExecutor(async (desc) => {
        callCount++;
        if (callCount === 1) {
          // spawn() call — hang forever
          return new Promise(() => {});
        }
        // send() call — resolve with response
        return new Promise<OperationResult>((resolve) => {
          sendResolve = resolve;
          // Resolve immediately for test
          resolve({
            operationId: 'op-send',
            sessionKey: typeof desc.session === 'object' && 'key' in desc.session
              ? desc.session.key
              : 'test',
            response: 'Correction acknowledged.',
            status: 'complete',
            durationMs: 30,
          });
        });
      });

      const { manager } = makeManager({ executor });

      const { runId } = await manager.spawn({
        label: 'Send target',
        task: 'Initial task.',
        parentSessionKey: 'main:telegram:123',
      });

      // Small delay to let spawn's runAgent start
      await new Promise((r) => setTimeout(r, 50));

      // Agent is still "running" because spawn's executor call hangs
      const response = await manager.send(runId, 'Please correct this.');

      expect(response).toBe('Correction acknowledged.');

      // Verify the send descriptor
      const sendCall = (executor.submit as any).mock.calls[1];
      expect(sendCall).toBeDefined();
      const sendDesc = sendCall[0];
      expect(sendDesc.source).toBe('subagent');
      expect(sendDesc.session.mode).toBe('existing');
      expect(sendDesc.message).toBe('Please correct this.');
    });

    it('marks run as failed when executor is not set', async () => {
      const bus = new EventBus();
      const sessionManager = makeMockSessionManager();
      const contextBuilder = makeMockContextBuilder();

      const manager = new SubAgentManager(
        bus,
        sessionManager,
        contextBuilder,
        { ...baseAgentConfig, workspaceDir: baseAgentConfig.workspaceDir },
        () => null,
      );

      // Don't call setExecutor() — runAgent() should fail internally
      const { runId } = await manager.spawn({
        label: 'No executor',
        task: 'Fail.',
        parentSessionKey: 'main:telegram:123',
      });

      // Wait for the fire-and-forget runAgent() to fail
      await vi.waitFor(
        () => {
          const run = manager.get(runId);
          expect(run?.status).not.toBe('running');
        },
        { timeout: 5000 },
      );

      const run = manager.get(runId);
      expect(run!.status).toBe('failed');
      expect(run!.error).toMatch(/executor not set/i);
    });
  });

  // ── setExecutor() ─────────────────────────────────────────────────────────

  describe('setExecutor()', () => {
    it('allows executor to be set after construction', () => {
      const bus = new EventBus();
      const sessionManager = makeMockSessionManager();
      const contextBuilder = makeMockContextBuilder();

      const manager = new SubAgentManager(
        bus,
        sessionManager,
        contextBuilder,
        { ...baseAgentConfig, workspaceDir: baseAgentConfig.workspaceDir },
        () => null,
      );

      const executor = makeMockExecutor();
      expect(() => manager.setExecutor(executor)).not.toThrow();
    });
  });
  // ── iteration limit → paused (parent decides whether to continue) ──────────

  describe('iteration limit', () => {
    it('pauses instead of failing, keeps the session, and resumes via send()', async () => {
      let call = 0;
      const executor = makeMockExecutor(async (desc) => {
        call++;
        if (call === 1) throw new IterationLimitError('halfway there', 150);
        return {
          operationId: 'op-2',
          sessionKey: (desc.session as any).key,
          response: 'finished after resume',
          status: 'complete' as const,
          durationMs: 5,
        };
      });
      const { manager } = makeManager({ executor });

      const { runId } = await manager.spawn({ task: 'long job', label: 'long', parentSessionKey: 'telegram:123' });
      const run = await manager.waitForCompletion(runId, 2000);

      expect(run?.status).toBe('paused');
      expect(run?.result).toBe('halfway there');
      expect(run?.pausedReason).toContain('150');
      // spawn used the tripled budget
      expect((executor.submit as any).mock.calls[0][0].maxIterations).toBe(baseAgentConfig.maxToolIterations * 3);

      const reply = await manager.send(runId, 'Continue where you left off.');
      expect(reply).toBe('finished after resume');
      expect(manager.get(runId)?.status).toBe('done');
      expect((executor.submit as any).mock.calls[1][0].session).toEqual({ mode: 'existing', key: `subagent:${runId}` });
    });

    it('re-pauses if the resumed send also runs out', async () => {
      const executor = makeMockExecutor(async () => { throw new IterationLimitError('still going', 150); });
      const { manager } = makeManager({ executor });
      const { runId } = await manager.spawn({ task: 'x', label: 'x', parentSessionKey: 'telegram:123' });
      await manager.waitForCompletion(runId, 2000);
      const reply = await manager.send(runId, 'Continue.');
      expect(reply).toContain('paused');
      expect(manager.get(runId)?.status).toBe('paused');
      expect(manager.kill(runId)).toBe(true);
      expect(manager.get(runId)?.status).toBe('killed');
    });
  });
});
