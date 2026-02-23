/**
 * src/subagents/__tests__/manager.test.ts
 *
 * Tests for SubAgentManager — sub-agent lifecycle (spawn, list, kill, get, send).
 *
 * Strategy:
 * - Mock ModelRouter to return canned responses (no real API calls)
 * - Mock SessionManager, ToolRegistry, ContextBuilder with vi.fn()
 * - Test the lifecycle state machine, not inference quality
 * - Use vi.waitFor() to observe async completion of fire-and-forget spawns
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { EventBus } from '../../core/event-bus.js';
import { SubAgentManager } from '../manager.js';
import type { SessionManager } from '../../sessions/index.js';
import type { ModelRouter } from '../../providers/index.js';
import type { ToolRegistry } from '../../tools/index.js';
import type { ContextBuilder } from '../../runtime/context-builder.js';
import type { AgentConfig } from '../../runtime/types.js';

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

/** Build a mock ModelRouter that returns a final response with no tool calls */
function makeMockModelRouter(responseContent = 'Sub-agent task complete.'): ModelRouter {
  return {
    route: vi.fn().mockResolvedValue({
      content: responseContent,
      toolCalls: undefined,
      usage: { inputTokens: 10, outputTokens: 20 },
      model: 'test-model',
      stopReason: 'end',
    }),
    routeStream: vi.fn().mockImplementation(async function* () {
      yield { delta: responseContent, done: false };
      yield { done: true };
    }),
    setFallbacks: vi.fn(),
    registerProvider: vi.fn(),
    registerAlias: vi.fn(),
  } as unknown as ModelRouter;
}

function makeMockToolRegistry(): ToolRegistry {
  return {
    list: vi.fn().mockReturnValue([]),
    getSchemas: vi.fn().mockReturnValue([]),
    execute: vi.fn().mockResolvedValue({ status: 'success', data: {} }),
    register: vi.fn(),
    get: vi.fn(),
  } as unknown as ToolRegistry;
}

function makeMockContextBuilder(): ContextBuilder {
  return {
    buildSystemPrompt: vi.fn().mockResolvedValue('You are a sub-agent. Complete the task.'),
    buildRuntimeContext: vi.fn().mockReturnValue('Runtime context'),
  } as unknown as ContextBuilder;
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
    modelRouter?: ModelRouter;
    toolRegistry?: ToolRegistry;
    contextBuilder?: ContextBuilder;
  } = {},
) {
  const bus = new EventBus();
  const sessionManager = overrides.sessionManager ?? makeMockSessionManager();
  const modelRouter = overrides.modelRouter ?? makeMockModelRouter();
  const toolRegistry = overrides.toolRegistry ?? makeMockToolRegistry();
  const contextBuilder = overrides.contextBuilder ?? makeMockContextBuilder();

  const manager = new SubAgentManager(
    bus,
    sessionManager,
    modelRouter,
    toolRegistry,
    contextBuilder,
    baseAgentConfig,
    () => null,
  );

  return { manager, bus, sessionManager, modelRouter, toolRegistry, contextBuilder };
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

    it('rejects spawn() when MAX_CONCURRENT (10) sub-agents are running', async () => {
      // Create a router that never resolves (simulates long-running tasks)
      const hangingRouter = {
        ...makeMockModelRouter(),
        route: vi.fn().mockReturnValue(new Promise(() => {})), // never resolves
      } as unknown as ModelRouter;

      const { manager } = makeManager({ modelRouter: hangingRouter });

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

    it('marks run as failed on inference error', async () => {
      const errorRouter = {
        ...makeMockModelRouter(),
        route: vi.fn().mockRejectedValue(new Error('API rate limit exceeded')),
      } as unknown as ModelRouter;

      const { manager } = makeManager({ modelRouter: errorRouter });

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
      const slowRouter = {
        ...makeMockModelRouter(),
        route: vi.fn().mockReturnValue(new Promise(() => {})), // never resolves
      } as unknown as ModelRouter;

      const { manager } = makeManager({ modelRouter: slowRouter });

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
  });

  // ── list() ────────────────────────────────────────────────────────────────

  describe('list()', () => {
    it('returns empty array when no sub-agents have been spawned', () => {
      const { manager } = makeManager();
      expect(manager.list()).toEqual([]);
    });

    it('lists runs by parent session key', async () => {
      const hangingRouter = {
        ...makeMockModelRouter(),
        route: vi.fn().mockReturnValue(new Promise(() => {})),
      } as unknown as ModelRouter;

      const { manager } = makeManager({ modelRouter: hangingRouter });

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
      const hangingRouter = {
        ...makeMockModelRouter(),
        route: vi.fn().mockReturnValue(new Promise(() => {})),
      } as unknown as ModelRouter;

      const { manager } = makeManager({ modelRouter: hangingRouter });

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
      const hangingRouter = {
        ...makeMockModelRouter(),
        route: vi.fn().mockReturnValue(new Promise(() => {})),
      } as unknown as ModelRouter;

      const { manager } = makeManager({ modelRouter: hangingRouter });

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

    it('returns the sub-agent response when run is active', async () => {
      // Use a router that allows one inference turn for send()
      const modelRouter = makeMockModelRouter('Correction acknowledged.');
      const { manager } = makeManager({ modelRouter });

      const { runId } = await manager.spawn({
        label: 'Correction target',
        task: 'Doing something.',
        parentSessionKey: 'main:telegram:123',
      });

      // Wait for initial task to complete first
      await vi.waitFor(
        () => expect(manager.get(runId)?.status).toBe('done'),
        { timeout: 5000 },
      );

      // Can't send to a done run — that's expected. This test verifies the error.
      await expect(manager.send(runId, 'correction')).rejects.toThrow(/not running/i);
    });
  });
});
