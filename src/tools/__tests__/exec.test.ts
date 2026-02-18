/**
 * src/tools/__tests__/exec.test.ts
 *
 * Tests for the exec and process tools.
 *
 * Tests cover:
 * - Simple command run and stdout capture
 * - Timeout kills long-running command
 * - Background mode returns sessionId immediately
 * - process(action=log) retrieves background session output
 * - process(action=list) shows running sessions
 * - process(action=kill) terminates and removes session
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { execTool, processTool, backgroundSessions } from '../core/exec.js';
import { EventBus } from '../../core/index.js';
import type { ToolContext } from '../types.js';

function makeContext(): ToolContext {
  return {
    sessionKey: 'test',
    workspaceDir: '/tmp',
    bus: new EventBus(),
  };
}

// Clear background sessions between tests
beforeEach(() => {
  backgroundSessions.clear();
});

// ─── exec — basic execution ────────────────────────────────────────────────────

describe('exec tool — basic execution', () => {
  it('runs a simple command and captures stdout', async () => {
    const result = await execTool.handler({ command: 'echo hello' }, makeContext());
    expect(result.status).toBe('success');
    const data = result.data as { stdout: string; stderr: string; exitCode: number };
    expect(data.stdout.trim()).toBe('hello');
    expect(data.exitCode).toBe(0);
  });

  it('captures stderr separately', async () => {
    const result = await execTool.handler(
      { command: 'echo errout >&2' },
      makeContext(),
    );
    expect(result.status).toBe('success');
    const data = result.data as { stdout: string; stderr: string };
    expect(data.stderr.trim()).toBe('errout');
  });

  it('returns non-zero exit code on failure', async () => {
    const result = await execTool.handler({ command: 'exit 42' }, makeContext());
    expect(result.status).toBe('success');
    const data = result.data as { exitCode: number };
    expect(data.exitCode).toBe(42);
  });

  it('uses workdir param to set cwd', async () => {
    const result = await execTool.handler(
      { command: 'pwd', workdir: '/tmp' },
      makeContext(),
    );
    expect(result.status).toBe('success');
    const data = result.data as { stdout: string };
    expect(data.stdout.trim()).toBe('/tmp');
  });
});

// ─── exec — timeout ────────────────────────────────────────────────────────────

describe('exec tool — timeout', () => {
  it('kills process after timeout seconds', async () => {
    // timeout=1 means 1 second; we give the vitest test 5s to be safe on WSL
    const result = await execTool.handler(
      { command: 'sleep 60', timeout: 1 },
      makeContext(),
    );
    // Timeout results in error status
    expect(result.status).toBe('error');
    expect(result.error).toMatch(/timed out/i);
  }, 5000);
});

// ─── exec — background ─────────────────────────────────────────────────────────

describe('exec tool — background mode', () => {
  it('returns sessionId immediately in background mode', async () => {
    const result = await execTool.handler(
      { command: 'echo bg-out', background: true },
      makeContext(),
    );
    expect(result.status).toBe('success');
    const data = result.data as { sessionId: string };
    expect(typeof data.sessionId).toBe('string');
    expect(data.sessionId.length).toBeGreaterThan(0);
  });

  it('stores session in backgroundSessions map', async () => {
    const result = await execTool.handler(
      { command: 'echo stored', background: true },
      makeContext(),
    );
    const { sessionId } = result.data as { sessionId: string };
    expect(backgroundSessions.has(sessionId)).toBe(true);
  });

  it('accumulates output in session after process completes', async () => {
    const result = await execTool.handler(
      { command: 'echo accumulated', background: true },
      makeContext(),
    );
    const { sessionId } = result.data as { sessionId: string };

    // Wait for process to finish
    await new Promise((resolve) => setTimeout(resolve, 500));

    const session = backgroundSessions.get(sessionId)!;
    expect(session.stdout).toContain('accumulated');
  });
});

// ─── process tool — list ──────────────────────────────────────────────────────

describe('process tool — list', () => {
  it('lists all background sessions', async () => {
    // Start two background sessions
    await execTool.handler({ command: 'echo a', background: true }, makeContext());
    await execTool.handler({ command: 'echo b', background: true }, makeContext());

    const result = await processTool.handler({ action: 'list' }, makeContext());
    expect(result.status).toBe('success');
    const { sessions } = result.data as { sessions: unknown[] };
    expect(sessions).toHaveLength(2);
  });

  it('returns empty sessions list when none running', async () => {
    const result = await processTool.handler({ action: 'list' }, makeContext());
    const { sessions } = result.data as { sessions: unknown[] };
    expect(sessions).toEqual([]);
  });
});

// ─── process tool — log ───────────────────────────────────────────────────────

describe('process tool — log', () => {
  it('returns accumulated output for a background session', async () => {
    const start = await execTool.handler(
      { command: 'echo logme', background: true },
      makeContext(),
    );
    const { sessionId } = start.data as { sessionId: string };

    // Wait for output
    await new Promise((resolve) => setTimeout(resolve, 500));

    const logResult = await processTool.handler(
      { action: 'log', sessionId },
      makeContext(),
    );
    expect(logResult.status).toBe('success');
    const data = logResult.data as { stdout: string };
    expect(data.stdout).toContain('logme');
  });

  it('returns error for unknown sessionId', async () => {
    const result = await processTool.handler(
      { action: 'log', sessionId: 'does-not-exist' },
      makeContext(),
    );
    expect(result.status).toBe('error');
  });

  it('returns error when sessionId is missing', async () => {
    const result = await processTool.handler({ action: 'log' }, makeContext());
    expect(result.status).toBe('error');
  });
});

// ─── process tool — poll ──────────────────────────────────────────────────────

describe('process tool — poll', () => {
  it('returns output when process is already done', async () => {
    const start = await execTool.handler(
      { command: 'echo polled', background: true },
      makeContext(),
    );
    const { sessionId } = start.data as { sessionId: string };

    // Wait for process to finish
    await new Promise((resolve) => setTimeout(resolve, 500));

    const poll = await processTool.handler(
      { action: 'poll', sessionId, timeout: 100 },
      makeContext(),
    );
    expect(poll.status).toBe('success');
    const data = poll.data as { stdout: string; done: boolean };
    expect(data.done).toBe(true);
    expect(data.stdout).toContain('polled');
  });
});

// ─── process tool — kill ──────────────────────────────────────────────────────

describe('process tool — kill', () => {
  it('kills a background session and removes it from the map', async () => {
    const start = await execTool.handler(
      { command: 'sleep 60', background: true },
      makeContext(),
    );
    const { sessionId } = start.data as { sessionId: string };
    expect(backgroundSessions.has(sessionId)).toBe(true);

    const killResult = await processTool.handler(
      { action: 'kill', sessionId },
      makeContext(),
    );
    expect(killResult.status).toBe('success');
    expect(backgroundSessions.has(sessionId)).toBe(false);
  });

  it('returns error for unknown sessionId on kill', async () => {
    const result = await processTool.handler(
      { action: 'kill', sessionId: 'ghost' },
      makeContext(),
    );
    expect(result.status).toBe('error');
  });
});

// ─── process tool — unknown action ────────────────────────────────────────────

describe('process tool — unknown action', () => {
  it('returns error for unrecognized action', async () => {
    const result = await processTool.handler({ action: 'explode' }, makeContext());
    expect(result.status).toBe('error');
    expect(result.error).toMatch(/unknown action/i);
  });
});
