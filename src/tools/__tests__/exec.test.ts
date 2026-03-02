/**
 * src/tools/__tests__/exec.test.ts
 *
 * Tests for the async exec tool system.
 *
 * Tests cover:
 * - exec spawns and returns taskId immediately
 * - exec_read returns output from offset
 * - exec_read returns exitCode when process completes
 * - exec_kill terminates a running process
 * - exec_list shows session's tasks
 * - Timeout kills long-running command
 * - Named vs auto-named tasks
 * - Log files are created on disk
 */

import { describe, it, expect, beforeEach } from 'vitest';
import { execTool, execReadTool, execKillTool, execListTool, backgroundSessions } from '../core/exec.js';
import { EventBus } from '../../core/index.js';
import type { ToolContext } from '../types.js';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';

let testDir: string;

function makeContext(sessionKey = 'test-session'): ToolContext {
  return {
    sessionKey,
    workspaceDir: testDir,
    bus: new EventBus(),
  };
}

beforeEach(() => {
  backgroundSessions.clear();
  testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'eta-exec-test-'));
});

// ─── exec — always async ──────────────────────────────────────────────────────

describe('exec tool — async spawning', () => {
  it('returns taskId immediately without blocking', async () => {
    const result = await execTool.handler({ command: 'echo hello' }, makeContext());
    expect(result.status).toBe('success');
    const data = result.data as { taskId: string; pid: number; status: string };
    expect(typeof data.taskId).toBe('string');
    expect(data.status).toBe('running');
    expect(typeof data.pid).toBe('number');
  });

  it('uses provided name as taskId', async () => {
    const result = await execTool.handler(
      { command: 'echo named', name: 'my-task' },
      makeContext(),
    );
    const data = result.data as { taskId: string };
    expect(data.taskId).toBe('my-task');
  });

  it('auto-generates name from command when not provided', async () => {
    const result = await execTool.handler({ command: 'ls -la /tmp' }, makeContext());
    const data = result.data as { taskId: string };
    expect(data.taskId).toBe('ls');
  });

  it('disambiguates taskId when name already active', async () => {
    await execTool.handler({ command: 'sleep 10', name: 'dupe', timeout: 10 }, makeContext());
    const result = await execTool.handler({ command: 'sleep 10', name: 'dupe', timeout: 10 }, makeContext());
    const data = result.data as { taskId: string };
    expect(data.taskId).not.toBe('dupe');
    expect(data.taskId).toMatch(/^dupe-/);
  });

  it('creates log file on disk', async () => {
    const result = await execTool.handler(
      { command: 'echo logged', name: 'log-test' },
      makeContext(),
    );
    const data = result.data as { logPath: string };
    expect(fs.existsSync(data.logPath)).toBe(true);
    const content = fs.readFileSync(data.logPath, 'utf-8');
    expect(content).toContain('# Task: log-test');
    expect(content).toContain('# Command: echo logged');
  });
});

// ─── exec_read — offset-based reading ─────────────────────────────────────────

describe('exec_read tool', () => {
  it('reads output from a completed process', async () => {
    const spawn = await execTool.handler(
      { command: 'echo hello-read', name: 'read-test' },
      makeContext(),
    );
    const { taskId } = spawn.data as { taskId: string };

    // Wait for process to finish
    await new Promise((resolve) => setTimeout(resolve, 500));

    const read = await execReadTool.handler({ taskId }, makeContext());
    expect(read.status).toBe('success');
    const data = read.data as { output: string; offset: number; status: string; exitCode: number };
    expect(data.output).toContain('hello-read');
    expect(data.status).toBe('exited');
    expect(data.exitCode).toBe(0);
    expect(data.offset).toBeGreaterThan(0);
  });

  it('supports offset-based sequential reads', async () => {
    const spawn = await execTool.handler(
      { command: "printf 'AAABBBCCC'", name: 'offset-test' },
      makeContext(),
    );
    const { taskId } = spawn.data as { taskId: string };

    await new Promise((resolve) => setTimeout(resolve, 500));

    // Read first 3 chars
    const read1 = await execReadTool.handler({ taskId, offset: 0, limit: 3 }, makeContext());
    const data1 = read1.data as { output: string; offset: number; hasMore: boolean };
    expect(data1.output).toBe('AAA');
    expect(data1.offset).toBe(3);
    expect(data1.hasMore).toBe(true);

    // Read next 3 chars from where we left off
    const read2 = await execReadTool.handler({ taskId, offset: data1.offset, limit: 3 }, makeContext());
    const data2 = read2.data as { output: string; offset: number };
    expect(data2.output).toBe('BBB');
    expect(data2.offset).toBe(6);
  });

  it('supports negative offset (read from end)', async () => {
    const spawn = await execTool.handler(
      { command: "printf 'AAABBBCCC'", name: 'neg-offset-test' },
      makeContext(),
    );
    const { taskId } = spawn.data as { taskId: string };

    await new Promise((resolve) => setTimeout(resolve, 500));

    // Read last 3 chars
    const read = await execReadTool.handler({ taskId, offset: -3 }, makeContext());
    const data = read.data as { output: string; offset: number; hasMore: boolean };
    expect(data.output).toBe('CCC');
    expect(data.hasMore).toBe(false);
  });

  it('clamps negative offset that exceeds buffer length', async () => {
    const spawn = await execTool.handler(
      { command: "printf 'ABC'", name: 'neg-clamp-test' },
      makeContext(),
    );
    const { taskId } = spawn.data as { taskId: string };

    await new Promise((resolve) => setTimeout(resolve, 500));

    // Request more from the end than exists — should clamp to 0
    const read = await execReadTool.handler({ taskId, offset: -9999 }, makeContext());
    const data = read.data as { output: string; offset: number };
    expect(data.output).toBe('ABC');
  });

  it('returns error for unknown taskId', async () => {
    const result = await execReadTool.handler({ taskId: 'ghost' }, makeContext());
    expect(result.status).toBe('error');
  });
});

// ─── exec_kill — process termination ──────────────────────────────────────────

describe('exec_kill tool', () => {
  it('kills a running process', async () => {
    const spawn = await execTool.handler(
      { command: 'sleep 60', name: 'kill-me', timeout: 60 },
      makeContext(),
    );
    const { taskId } = spawn.data as { taskId: string };

    const kill = await execKillTool.handler({ taskId }, makeContext());
    expect(kill.status).toBe('success');
    const data = kill.data as { status: string };
    expect(data.status).toBe('killed');
  });

  it('returns error for unknown taskId', async () => {
    const result = await execKillTool.handler({ taskId: 'nope' }, makeContext());
    expect(result.status).toBe('error');
  });
});

// ─── exec_list — session-scoped listing ───────────────────────────────────────

describe('exec_list tool', () => {
  it('lists tasks for the current session', async () => {
    const ctx = makeContext('list-session');
    await execTool.handler({ command: 'echo a', name: 'task-a' }, ctx);
    await execTool.handler({ command: 'echo b', name: 'task-b' }, ctx);

    const result = await execListTool.handler({}, ctx);
    expect(result.status).toBe('success');
    const { tasks } = result.data as { tasks: Array<{ taskId: string }> };
    expect(tasks).toHaveLength(2);
    expect(tasks.map((t) => t.taskId)).toContain('task-a');
    expect(tasks.map((t) => t.taskId)).toContain('task-b');
  });

  it('returns empty list for session with no tasks', async () => {
    const result = await execListTool.handler({}, makeContext('empty-session'));
    const { tasks } = result.data as { tasks: unknown[] };
    expect(tasks).toEqual([]);
  });

  it('does not leak tasks across sessions', async () => {
    await execTool.handler({ command: 'echo x', name: 'session1-task' }, makeContext('session-1'));
    await execTool.handler({ command: 'echo y', name: 'session2-task' }, makeContext('session-2'));

    const list1 = await execListTool.handler({}, makeContext('session-1'));
    const tasks1 = (list1.data as { tasks: Array<{ taskId: string }> }).tasks;
    expect(tasks1).toHaveLength(1);
    expect(tasks1[0].taskId).toBe('session1-task');

    const list2 = await execListTool.handler({}, makeContext('session-2'));
    const tasks2 = (list2.data as { tasks: Array<{ taskId: string }> }).tasks;
    expect(tasks2).toHaveLength(1);
    expect(tasks2[0].taskId).toBe('session2-task');
  });
});

// ─── exec — timeout ────────────────────────────────────────────────────────────

describe('exec tool — timeout', () => {
  it('kills process after timeout and sets status to timeout', async () => {
    const spawn = await execTool.handler(
      { command: 'sleep 60', name: 'timeout-test', timeout: 1 },
      makeContext(),
    );
    const { taskId } = spawn.data as { taskId: string };

    // Wait for timeout to fire
    await new Promise((resolve) => setTimeout(resolve, 1500));

    const read = await execReadTool.handler({ taskId }, makeContext());
    const data = read.data as { status: string };
    expect(data.status).toBe('timeout');
  }, 5000);
});

// ─── Log directory structure ──────────────────────────────────────────────────

describe('exec — log directory structure', () => {
  it('creates session-scoped log directory', async () => {
    const ctx = makeContext('telegram-123456789');
    await execTool.handler({ command: 'echo dir-test', name: 'dir-check' }, ctx);

    const logDir = path.join(testDir, 'exec_logs', 'telegram-123456789');
    expect(fs.existsSync(logDir)).toBe(true);

    const files = fs.readdirSync(logDir);
    expect(files.length).toBe(1);
    expect(files[0]).toMatch(/^\d{8}-\d{6}-dir-check\.log$/);
  });
});
