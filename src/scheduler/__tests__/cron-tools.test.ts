/**
 * src/scheduler/__tests__/cron-tools.test.ts
 *
 * Tests for the cron management tools registered with ToolRegistry.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { JobStore } from '../job-store.js';
import { createCronTools } from '../cron-tools.js';
import type { Scheduler } from '../scheduler.js';
import type { ToolContext } from '../../tools/types.js';
import { EventBus } from '../../core/event-bus.js';

// ─── Helpers ──────────────────────────────────────────────────────────────────

function tempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'uorch-cron-tools-test-'));
}

function makeMockScheduler(): Scheduler {
  return {
    forceRun: vi.fn().mockResolvedValue({
      id: 'run-1',
      jobId: 'job-1',
      startedAt: 1000,
      completedAt: 2000,
      status: 'success',
      result: 'done',
    }),
    start: vi.fn(),
    stop: vi.fn(),
  } as unknown as Scheduler;
}

function makeContext(dir: string): ToolContext {
  return {
    sessionKey: 'test',
    workspaceDir: dir,
    bus: new EventBus(),
  };
}

// ─── Tests ────────────────────────────────────────────────────────────────────

describe('cron_tools', () => {
  let dir: string;
  let store: JobStore;
  let mockScheduler: Scheduler;
  let ctx: ToolContext;

  beforeEach(() => {
    dir = tempDir();
    store = new JobStore(dir);
    mockScheduler = makeMockScheduler();
    ctx = makeContext(dir);
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  function tools() {
    const list = createCronTools(store, mockScheduler);
    return Object.fromEntries(list.map((t) => [t.name, t]));
  }

  // ─── cron_list ─────────────────────────────────────────────────────────────

  describe('cron_list', () => {
    it('returns empty list when no jobs', async () => {
      const result = await tools()['cron_list']!.handler({}, ctx);
      expect(result.status).toBe('success');
      expect((result.data as { count: number }).count).toBe(0);
    });

    it('returns jobs after adding one', async () => {
      // Add via cron_add first
      await tools()['cron_add']!.handler({
        name: 'My Job',
        scheduleKind: 'every',
        everyMs: 60_000,
        payloadKind: 'systemEvent',
        payloadText: 'hello',
        sessionTarget: 'main',
      }, ctx);

      const result = await tools()['cron_list']!.handler({}, ctx);
      expect(result.status).toBe('success');
      expect((result.data as { count: number }).count).toBe(1);
    });

    it('respects includeDisabled flag', async () => {
      await tools()['cron_add']!.handler({
        name: 'Disabled Job',
        scheduleKind: 'every',
        everyMs: 60_000,
        payloadKind: 'systemEvent',
        payloadText: 'hello',
        sessionTarget: 'main',
        enabled: false,
      }, ctx);

      const withoutDisabled = await tools()['cron_list']!.handler({}, ctx);
      expect((withoutDisabled.data as { count: number }).count).toBe(0);

      const withDisabled = await tools()['cron_list']!.handler({ includeDisabled: true }, ctx);
      expect((withDisabled.data as { count: number }).count).toBe(1);
    });
  });

  // ─── cron_add ──────────────────────────────────────────────────────────────

  describe('cron_add', () => {
    it('adds a cron schedule job', async () => {
      const result = await tools()['cron_add']!.handler({
        name: 'Daily 9am',
        scheduleKind: 'cron',
        cronExpr: '0 9 * * 1-5',
        payloadKind: 'systemEvent',
        payloadText: 'Good morning',
        sessionTarget: 'main',
      }, ctx);

      expect(result.status).toBe('success');
      const jobId = (result.data as { jobId: string }).jobId;
      expect(jobId).toBeTruthy();

      const job = store.get(jobId);
      expect(job!.name).toBe('Daily 9am');
      expect(job!.schedule).toEqual({ kind: 'cron', expr: '0 9 * * 1-5', tz: undefined });
    });

    it('adds an every schedule job', async () => {
      const result = await tools()['cron_add']!.handler({
        name: 'Hourly',
        scheduleKind: 'every',
        everyMs: 3_600_000,
        payloadKind: 'systemEvent',
        payloadText: 'hourly ping',
        sessionTarget: 'main',
      }, ctx);

      expect(result.status).toBe('success');
    });

    it('adds an at (one-shot) job', async () => {
      const at = new Date(Date.now() + 60_000).toISOString();
      const result = await tools()['cron_add']!.handler({
        name: 'One Shot',
        scheduleKind: 'at',
        at,
        payloadKind: 'agentTurn',
        payloadMessage: 'do the thing',
        sessionTarget: 'isolated',
      }, ctx);

      expect(result.status).toBe('success');
    });

    it('rejects invalid cron expression', async () => {
      const result = await tools()['cron_add']!.handler({
        name: 'Bad Cron',
        scheduleKind: 'cron',
        cronExpr: 'not a cron',
        payloadKind: 'systemEvent',
        payloadText: 'hi',
        sessionTarget: 'main',
      }, ctx);

      expect(result.status).toBe('error');
      expect(result.error).toContain('Invalid cron expression');
    });

    it('rejects missing cronExpr for cron schedule', async () => {
      const result = await tools()['cron_add']!.handler({
        name: 'Bad',
        scheduleKind: 'cron',
        payloadKind: 'systemEvent',
        payloadText: 'hi',
        sessionTarget: 'main',
      }, ctx);

      expect(result.status).toBe('error');
    });

    it('rejects missing payloadText for systemEvent', async () => {
      const result = await tools()['cron_add']!.handler({
        name: 'Bad',
        scheduleKind: 'every',
        everyMs: 60_000,
        payloadKind: 'systemEvent',
        sessionTarget: 'main',
      }, ctx);

      expect(result.status).toBe('error');
    });
  });

  // ─── cron_update ───────────────────────────────────────────────────────────

  describe('cron_update', () => {
    it('updates job name and enabled status', async () => {
      // Add a job first
      const addResult = await tools()['cron_add']!.handler({
        name: 'Original',
        scheduleKind: 'every',
        everyMs: 60_000,
        payloadKind: 'systemEvent',
        payloadText: 'hi',
        sessionTarget: 'main',
      }, ctx);
      const jobId = (addResult.data as { jobId: string }).jobId;

      const result = await tools()['cron_update']!.handler({
        jobId,
        name: 'Updated',
        enabled: false,
      }, ctx);

      expect(result.status).toBe('success');
      const job = store.get(jobId);
      expect(job!.name).toBe('Updated');
      expect(job!.enabled).toBe(false);
    });

    it('returns error for unknown job', async () => {
      const result = await tools()['cron_update']!.handler({
        jobId: 'nonexistent',
        name: 'New Name',
      }, ctx);

      expect(result.status).toBe('error');
    });
  });

  // ─── cron_remove ───────────────────────────────────────────────────────────

  describe('cron_remove', () => {
    it('removes an existing job', async () => {
      const addResult = await tools()['cron_add']!.handler({
        name: 'To Remove',
        scheduleKind: 'every',
        everyMs: 60_000,
        payloadKind: 'systemEvent',
        payloadText: 'bye',
        sessionTarget: 'main',
      }, ctx);
      const jobId = (addResult.data as { jobId: string }).jobId;

      const result = await tools()['cron_remove']!.handler({ jobId }, ctx);
      expect(result.status).toBe('success');
      expect(store.get(jobId)).toBeUndefined();
    });

    it('returns error for unknown job', async () => {
      const result = await tools()['cron_remove']!.handler({ jobId: 'nonexistent' }, ctx);
      expect(result.status).toBe('error');
    });
  });

  // ─── cron_run ──────────────────────────────────────────────────────────────

  describe('cron_run', () => {
    it('calls scheduler.forceRun and returns run data', async () => {
      const result = await tools()['cron_run']!.handler({ jobId: 'job-1' }, ctx);

      expect(result.status).toBe('success');
      expect(mockScheduler.forceRun).toHaveBeenCalledWith('job-1');
      const data = result.data as { runId: string; status: string };
      expect(data.runId).toBe('run-1');
      expect(data.status).toBe('success');
    });

    it('returns error when forceRun throws', async () => {
      vi.mocked(mockScheduler.forceRun).mockRejectedValue(new Error('job not found'));
      const result = await tools()['cron_run']!.handler({ jobId: 'bad-job' }, ctx);
      expect(result.status).toBe('error');
    });
  });

  // ─── cron_runs ─────────────────────────────────────────────────────────────

  describe('cron_runs', () => {
    it('returns run history for a job', async () => {
      // Add a job and some runs
      store.add({
        id: 'my-job',
        name: 'My Job',
        schedule: { kind: 'every', everyMs: 60_000 },
        payload: { kind: 'systemEvent', text: 'hi' },
        delivery: { mode: 'none' },
        sessionTarget: 'main',
        enabled: true,
        createdAt: Date.now(),
      });

      store.addRun({ id: 'r1', jobId: 'my-job', startedAt: 1000, status: 'success', result: 'ok' });
      store.addRun({ id: 'r2', jobId: 'my-job', startedAt: 2000, status: 'failed', error: 'oops' });

      const result = await tools()['cron_runs']!.handler({ jobId: 'my-job', limit: 10 }, ctx);

      expect(result.status).toBe('success');
      const data = result.data as { count: number; runs: Array<{ id: string }> };
      expect(data.count).toBe(2);
    });

    it('returns empty runs for job with no history', async () => {
      const result = await tools()['cron_runs']!.handler({ jobId: 'unknown' }, ctx);
      expect(result.status).toBe('success');
      expect((result.data as { count: number }).count).toBe(0);
    });
  });
});
