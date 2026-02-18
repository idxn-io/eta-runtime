/**
 * src/scheduler/__tests__/job-store.test.ts
 *
 * Tests for JobStore — file-based job definition and run history persistence.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { JobStore } from '../job-store.js';
import type { CronJobDefinition, JobRun } from '../types.js';

// ─── Helpers ──────────────────────────────────────────────────────────────────

function tempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'uorch-job-store-test-'));
}

function makeJob(overrides: Partial<CronJobDefinition> = {}): CronJobDefinition {
  return {
    id: 'test-job-1',
    name: 'Test Job',
    schedule: { kind: 'every', everyMs: 60_000 },
    payload: { kind: 'systemEvent', text: 'hello' },
    delivery: { mode: 'none' },
    sessionTarget: 'main',
    enabled: true,
    createdAt: Date.now(),
    ...overrides,
  };
}

function makeRun(overrides: Partial<JobRun> = {}): JobRun {
  return {
    id: 'run-1',
    jobId: 'test-job-1',
    startedAt: Date.now(),
    status: 'running',
    ...overrides,
  };
}

// ─── Tests ────────────────────────────────────────────────────────────────────

describe('JobStore', () => {
  let dir: string;
  let store: JobStore;

  beforeEach(() => {
    dir = tempDir();
    store = new JobStore(dir);
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  // ─── Directory creation ────────────────────────────────────────────────────

  it('creates directories on first access', () => {
    expect(fs.existsSync(dir)).toBe(true);
    expect(fs.existsSync(path.join(dir, 'runs'))).toBe(true);
  });

  it('creates jobs.json on first write', () => {
    const job = makeJob();
    store.add(job);
    expect(fs.existsSync(path.join(dir, 'jobs.json'))).toBe(true);
  });

  // ─── Add + Get ─────────────────────────────────────────────────────────────

  it('add and get round-trips a job', () => {
    const job = makeJob();
    store.add(job);
    const retrieved = store.get('test-job-1');
    expect(retrieved).toEqual(job);
  });

  it('throws when adding a duplicate job id', () => {
    store.add(makeJob());
    expect(() => store.add(makeJob())).toThrow(/already exists/);
  });

  it('returns undefined for unknown job', () => {
    expect(store.get('nonexistent')).toBeUndefined();
  });

  // ─── List ─────────────────────────────────────────────────────────────────

  it('list returns only enabled jobs by default', () => {
    store.add(makeJob({ id: 'j1', enabled: true }));
    store.add(makeJob({ id: 'j2', enabled: false }));

    const enabled = store.list();
    expect(enabled).toHaveLength(1);
    expect(enabled[0]!.id).toBe('j1');
  });

  it('list with includeDisabled returns all jobs', () => {
    store.add(makeJob({ id: 'j1', enabled: true }));
    store.add(makeJob({ id: 'j2', enabled: false }));

    const all = store.list(true);
    expect(all).toHaveLength(2);
  });

  it('returns empty list when no jobs', () => {
    expect(store.list()).toEqual([]);
  });

  // ─── Update ───────────────────────────────────────────────────────────────

  it('update patches a job', () => {
    store.add(makeJob());
    store.update('test-job-1', { name: 'Updated Name', enabled: false });

    const job = store.get('test-job-1');
    expect(job!.name).toBe('Updated Name');
    expect(job!.enabled).toBe(false);
    // Other fields unchanged
    expect(job!.sessionTarget).toBe('main');
  });

  it('update throws for unknown job', () => {
    expect(() => store.update('nonexistent', { enabled: false })).toThrow(/not found/);
  });

  it('update does not change the job id', () => {
    store.add(makeJob());
    // Attempt to change id via patch (should be ignored/overridden)
    store.update('test-job-1', { id: 'hacked-id' } as Partial<CronJobDefinition>);
    expect(store.get('test-job-1')!.id).toBe('test-job-1');
    expect(store.get('hacked-id')).toBeUndefined();
  });

  // ─── Remove ───────────────────────────────────────────────────────────────

  it('remove deletes a job', () => {
    store.add(makeJob());
    store.remove('test-job-1');
    expect(store.get('test-job-1')).toBeUndefined();
    expect(store.list(true)).toHaveLength(0);
  });

  it('remove is idempotent for unknown ids', () => {
    // Should not throw
    expect(() => store.remove('nonexistent')).not.toThrow();
  });

  // ─── Persistence ──────────────────────────────────────────────────────────

  it('persists across store re-instantiation', () => {
    store.add(makeJob());
    // Create a new store instance pointing at the same dir
    const store2 = new JobStore(dir);
    expect(store2.get('test-job-1')).toBeDefined();
  });

  it('atomic write — jobs.json is always valid JSON', () => {
    store.add(makeJob({ id: 'j1' }));
    store.add(makeJob({ id: 'j2' }));
    store.add(makeJob({ id: 'j3' }));

    const raw = fs.readFileSync(path.join(dir, 'jobs.json'), 'utf-8');
    expect(() => JSON.parse(raw)).not.toThrow();
    expect((JSON.parse(raw) as unknown[]).length).toBe(3);
  });

  // ─── Run History ──────────────────────────────────────────────────────────

  it('addRun appends a run to JSONL', () => {
    store.add(makeJob());
    const run = makeRun();
    store.addRun(run);

    const runPath = path.join(dir, 'runs', 'test-job-1.jsonl');
    expect(fs.existsSync(runPath)).toBe(true);
    const lines = fs.readFileSync(runPath, 'utf-8').trim().split('\n');
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0]!)).toMatchObject({ id: 'run-1', status: 'running' });
  });

  it('getRuns returns runs newest-first', () => {
    store.add(makeJob());
    store.addRun(makeRun({ id: 'run-1', startedAt: 1000 }));
    store.addRun(makeRun({ id: 'run-2', startedAt: 2000 }));
    store.addRun(makeRun({ id: 'run-3', startedAt: 3000 }));

    const runs = store.getRuns('test-job-1');
    expect(runs[0]!.id).toBe('run-3');
    expect(runs[1]!.id).toBe('run-2');
    expect(runs[2]!.id).toBe('run-1');
  });

  it('getRuns respects limit', () => {
    store.add(makeJob());
    for (let i = 0; i < 5; i++) {
      store.addRun(makeRun({ id: `run-${i}`, startedAt: i * 1000 }));
    }
    const runs = store.getRuns('test-job-1', 3);
    expect(runs).toHaveLength(3);
  });

  it('getRuns returns empty array for unknown job', () => {
    expect(store.getRuns('nonexistent')).toEqual([]);
  });

  it('updateRun patches an existing run', () => {
    store.add(makeJob());
    const run = makeRun({ id: 'run-1', status: 'running' });
    store.addRun(run);

    store.updateRun('run-1', { status: 'success', completedAt: 9999, result: 'done' });

    const runs = store.getRuns('test-job-1');
    expect(runs[0]!.status).toBe('success');
    expect(runs[0]!.completedAt).toBe(9999);
    expect(runs[0]!.result).toBe('done');
  });

  it('multiple jobs have separate run files', () => {
    store.add(makeJob({ id: 'j1' }));
    store.add(makeJob({ id: 'j2' }));

    store.addRun(makeRun({ id: 'r1', jobId: 'j1' }));
    store.addRun(makeRun({ id: 'r2', jobId: 'j2' }));

    expect(store.getRuns('j1')).toHaveLength(1);
    expect(store.getRuns('j2')).toHaveLength(1);
    expect(store.getRuns('j1')[0]!.id).toBe('r1');
    expect(store.getRuns('j2')[0]!.id).toBe('r2');
  });
});
