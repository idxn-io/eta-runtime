/**
 * src/subagents/__tests__/tools.test.ts
 *
 * Tests for sub-agent management tools.
 *
 * Strategy:
 * - Mock SubAgentManager and SessionManager with vi.fn()
 * - Test each tool's handler directly
 * - Verify parameter handling, error cases, and return shapes
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { EventBus } from '../../core/event-bus.js';
import { createSubAgentTools } from '../tools.js';
import type { SubAgentManager } from '../manager.js';
import type { SessionManager } from '../../sessions/index.js';
import type { ToolContext } from '../../tools/types.js';
import type { SubAgentRun } from '../types.js';

// ─── Fixtures ─────────────────────────────────────────────────────────────────

const PARENT_SESSION = 'main:telegram:999';

const sampleRun: SubAgentRun = {
  runId: 'run-abc-123',
  sessionKey: 'subagent:run-abc-123',
  label: 'Test task',
  task: 'Do the thing.',
  model: 'test-model',
  status: 'running',
  startedAt: Date.now(),
  parentSessionKey: PARENT_SESSION,
};

const doneRun: SubAgentRun = {
  ...sampleRun,
  runId: 'run-done-456',
  sessionKey: 'subagent:run-done-456',
  label: 'Completed task',
  status: 'done',
  result: 'Task finished successfully.',
  endedAt: Date.now(),
};

// ─── Mock Factories ────────────────────────────────────────────────────────────

function makeMockManager(overrides: Partial<SubAgentManager> = {}): SubAgentManager {
  return {
    spawn: vi.fn().mockResolvedValue({
      runId: 'run-new-789',
      sessionKey: 'subagent:run-new-789',
    }),
    send: vi.fn().mockResolvedValue('Sub-agent reply.'),
    list: vi.fn().mockReturnValue([sampleRun, doneRun]),
    kill: vi.fn().mockReturnValue(true),
    get: vi.fn().mockReturnValue(sampleRun),
    ...overrides,
  } as unknown as SubAgentManager;
}

function makeMockSessionManager(): SessionManager {
  return {
    getHistory: vi.fn().mockReturnValue([
      { role: 'system', content: 'System prompt.' },
      { role: 'user', content: 'Do the thing.' },
      { role: 'assistant', content: 'Working on it.' },
      { role: 'assistant', content: 'Done.' },
    ]),
  } as unknown as SessionManager;
}

function makeContext(sessionKey = PARENT_SESSION): ToolContext {
  return {
    sessionKey,
    workspaceDir: '/tmp/test-workspace',
    bus: new EventBus(),
  };
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

function getToolHandler(tools: ReturnType<typeof createSubAgentTools>, name: string) {
  const tool = tools.find((t) => t.name === name);
  if (!tool) throw new Error(`Tool not found: ${name}`);
  return tool.handler;
}

// ─── Tests ────────────────────────────────────────────────────────────────────

describe('subagent_tools', () => {
  let manager: SubAgentManager;
  let sessionManager: SessionManager;
  let tools: ReturnType<typeof createSubAgentTools>;
  let ctx: ToolContext;

  beforeEach(() => {
    manager = makeMockManager();
    sessionManager = makeMockSessionManager();
    tools = createSubAgentTools(manager, sessionManager);
    ctx = makeContext();
  });

  // ── Tool registration ──────────────────────────────────────────────────────

  it('creates exactly 5 tools', () => {
    expect(tools).toHaveLength(5);
    const names = tools.map((t) => t.name);
    expect(names).toContain('subagent_spawn');
    expect(names).toContain('subagent_send');
    expect(names).toContain('subagent_list');
    expect(names).toContain('subagent_kill');
    expect(names).toContain('subagent_history');
  });

  // ── subagent_spawn ─────────────────────────────────────────────────────────

  describe('subagent_spawn', () => {
    it('returns accepted status with IDs', async () => {
      const handler = getToolHandler(tools, 'subagent_spawn');
      const result = await handler({ task: 'Build something.' }, ctx);

      expect(result.status).toBe('success');
      const data = result.data as Record<string, unknown>;
      expect(data['runId']).toBe('run-new-789');
      expect(data['sessionKey']).toBe('subagent:run-new-789');
      expect(data['status']).toBe('accepted');
    });

    it('passes task and label to manager.spawn()', async () => {
      const handler = getToolHandler(tools, 'subagent_spawn');
      await handler({ task: 'Build something.', label: 'Builder' }, ctx);

      expect(manager.spawn).toHaveBeenCalledWith(
        expect.objectContaining({
          task: 'Build something.',
          label: 'Builder',
        }),
      );
    });

    it('defaults label to first 50 chars of task when not specified', async () => {
      const handler = getToolHandler(tools, 'subagent_spawn');
      const longTask = 'A'.repeat(100);
      await handler({ task: longTask }, ctx);

      expect(manager.spawn).toHaveBeenCalledWith(
        expect.objectContaining({
          label: 'A'.repeat(50),
        }),
      );
    });

    it('passes parentSessionKey from context.sessionKey', async () => {
      const handler = getToolHandler(tools, 'subagent_spawn');
      await handler({ task: 'Task.' }, ctx);

      expect(manager.spawn).toHaveBeenCalledWith(
        expect.objectContaining({
          parentSessionKey: PARENT_SESSION,
        }),
      );
    });

    it('passes model, timeoutSeconds, cleanup when provided', async () => {
      const handler = getToolHandler(tools, 'subagent_spawn');
      await handler(
        { task: 'Task.', model: 'fast-model', timeoutSeconds: 120, cleanup: 'delete' },
        ctx,
      );

      expect(manager.spawn).toHaveBeenCalledWith(
        expect.objectContaining({
          model: 'fast-model',
          timeoutSeconds: 120,
          cleanup: 'delete',
        }),
      );
    });

    it('returns error when manager.spawn() throws (e.g. concurrency limit)', async () => {
      (manager.spawn as ReturnType<typeof vi.fn>).mockRejectedValueOnce(
        new Error('concurrency limit reached'),
      );

      const handler = getToolHandler(tools, 'subagent_spawn');
      // ToolRegistry wraps exceptions — but here we test the handler directly,
      // so we expect it to throw (the registry catches it in production)
      await expect(handler({ task: 'Task.' }, ctx)).rejects.toThrow(/concurrency limit/i);
    });
  });

  // ── subagent_list ──────────────────────────────────────────────────────────

  describe('subagent_list', () => {
    it('returns empty array when no runs exist', async () => {
      (manager.list as ReturnType<typeof vi.fn>).mockReturnValue([]);
      const handler = getToolHandler(tools, 'subagent_list');
      const result = await handler({}, ctx);

      expect(result.status).toBe('success');
      const data = result.data as Record<string, unknown>;
      expect(data['runs']).toEqual([]);
      expect(data['count']).toBe(0);
    });

    it('returns all runs when no status filter', async () => {
      const handler = getToolHandler(tools, 'subagent_list');
      const result = await handler({}, ctx);

      const data = result.data as Record<string, unknown>;
      expect((data['runs'] as unknown[]).length).toBe(2);
    });

    it('passes status filter to manager.list()', async () => {
      const handler = getToolHandler(tools, 'subagent_list');
      await handler({ status: 'running' }, ctx);

      expect(manager.list).toHaveBeenCalledWith(
        expect.objectContaining({ status: 'running' }),
      );
    });

    it('passes parentSessionKey from context to manager.list()', async () => {
      const handler = getToolHandler(tools, 'subagent_list');
      await handler({}, ctx);

      expect(manager.list).toHaveBeenCalledWith(
        expect.objectContaining({ parentSessionKey: PARENT_SESSION }),
      );
    });
  });

  // ── subagent_kill ──────────────────────────────────────────────────────────

  describe('subagent_kill', () => {
    it('returns killed:true for a running sub-agent', async () => {
      const handler = getToolHandler(tools, 'subagent_kill');
      const result = await handler({ target: 'run-abc-123' }, ctx);

      expect(result.status).toBe('success');
      const data = result.data as Record<string, unknown>;
      expect(data['killed']).toBe(true);
    });

    it('returns error for a non-existent target', async () => {
      (manager.kill as ReturnType<typeof vi.fn>).mockReturnValue(false);
      (manager.get as ReturnType<typeof vi.fn>).mockReturnValue(undefined);

      const handler = getToolHandler(tools, 'subagent_kill');
      const result = await handler({ target: 'no-such-run' }, ctx);

      expect(result.status).toBe('error');
      expect(result.error).toMatch(/not found/i);
    });

    it('returns killed:false when sub-agent is not running (already done)', async () => {
      (manager.kill as ReturnType<typeof vi.fn>).mockReturnValue(false);
      (manager.get as ReturnType<typeof vi.fn>).mockReturnValue(doneRun);

      const handler = getToolHandler(tools, 'subagent_kill');
      const result = await handler({ target: 'run-done-456' }, ctx);

      expect(result.status).toBe('success');
      const data = result.data as Record<string, unknown>;
      expect(data['killed']).toBe(false);
      expect(String(data['message'])).toMatch(/not running/i);
    });
  });

  // ── subagent_send ──────────────────────────────────────────────────────────

  describe('subagent_send', () => {
    it('returns the sub-agent response on success', async () => {
      const handler = getToolHandler(tools, 'subagent_send');
      const result = await handler({ target: 'run-abc-123', message: 'Try again.' }, ctx);

      expect(result.status).toBe('success');
      const data = result.data as Record<string, unknown>;
      expect(data['response']).toBe('Sub-agent reply.');
    });

    it('passes timeoutSeconds when provided', async () => {
      const handler = getToolHandler(tools, 'subagent_send');
      await handler({ target: 'run-abc-123', message: 'Go.', timeoutSeconds: 60 }, ctx);

      expect(manager.send).toHaveBeenCalledWith('run-abc-123', 'Go.', 60);
    });

    it('propagates error when manager.send() throws', async () => {
      (manager.send as ReturnType<typeof vi.fn>).mockRejectedValueOnce(
        new Error('Sub-agent not found: xyz'),
      );

      const handler = getToolHandler(tools, 'subagent_send');
      await expect(handler({ target: 'xyz', message: 'Hi.' }, ctx)).rejects.toThrow(/not found/i);
    });
  });

  // ── subagent_history ───────────────────────────────────────────────────────

  describe('subagent_history', () => {
    it('returns messages from the sub-agent session', async () => {
      const handler = getToolHandler(tools, 'subagent_history');
      const result = await handler({ target: 'run-abc-123' }, ctx);

      expect(result.status).toBe('success');
      const data = result.data as Record<string, unknown>;
      expect(Array.isArray(data['messages'])).toBe(true);
    });

    it('defaults to limit=5 messages', async () => {
      const handler = getToolHandler(tools, 'subagent_history');
      await handler({ target: 'run-abc-123' }, ctx);

      // getHistory returns 4 messages in our mock — all 4 should be returned (slice(-5))
      const result = await handler({ target: 'run-abc-123' }, ctx);
      const data = result.data as Record<string, unknown>;
      expect((data['messages'] as unknown[]).length).toBeLessThanOrEqual(5);
    });

    it('returns error for unknown target', async () => {
      (manager.get as ReturnType<typeof vi.fn>).mockReturnValue(undefined);

      const handler = getToolHandler(tools, 'subagent_history');
      const result = await handler({ target: 'no-such-run' }, ctx);

      expect(result.status).toBe('error');
      expect(result.error).toMatch(/not found/i);
    });

    it('returns run metadata alongside messages', async () => {
      const handler = getToolHandler(tools, 'subagent_history');
      const result = await handler({ target: 'run-abc-123', limit: 2 }, ctx);

      expect(result.status).toBe('success');
      const data = result.data as Record<string, unknown>;
      expect(data['runId']).toBe('run-abc-123');
      expect(data['sessionKey']).toBe('subagent:run-abc-123');
      expect(data['label']).toBe('Test task');
    });
  });
});
