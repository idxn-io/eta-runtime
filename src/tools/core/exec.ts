/**
 * src/tools/core/exec.ts
 *
 * Shell execution tools: `exec` and `process`.
 *
 * `exec`:  Run a shell command synchronously (with timeout) or in the background.
 *          Background mode returns a session ID immediately; output accumulates.
 *
 * `process`: Inspect/interact with background exec sessions.
 *            Actions: list, poll (wait for output), log (dump buffered output), kill.
 *
 * Security note: No shell injection protection — single trusted user.
 * The agent runtime is trusted code invoking trusted commands.
 *
 * Background sessions map: sessionId → BackgroundSession
 * Managed as module-level state so both tool registrations share the same map.
 */

import { spawn } from 'child_process';
import { randomUUID } from 'crypto';
import type { ToolDefinition, ToolResult } from '../types.js';

// ─── Background Session State ─────────────────────────────────────────────────

interface BackgroundSession {
  pid: number | undefined;
  command: string;
  stdout: string;
  stderr: string;
  exitCode: number | null;
  done: boolean;
  startedAt: number;
  /** Resolvers waiting for new output (poll action) */
  waiters: Array<(output: string) => void>;
}

/** Module-level map — shared across all exec tool invocations in this process */
export const backgroundSessions = new Map<string, BackgroundSession>();

// ─── Helpers ──────────────────────────────────────────────────────────────────

function spawnProcess(
  command: string,
  workdir: string,
): ReturnType<typeof spawn> {
  // detached: true creates a new process group so we can kill the entire group
  // (shell + all its children) with kill(-pid, signal).
  // Without this, killing the shell leaves subprocesses holding the pipe open,
  // which prevents the 'close' event from ever firing.
  return spawn(command, { shell: true, cwd: workdir, detached: true });
}

/**
 * Kill a spawned process and its entire process group.
 * Falls back to killing just the process if the group kill fails.
 */
function killProcessGroup(child: ReturnType<typeof spawn>, signal: NodeJS.Signals = 'SIGKILL'): void {
  if (child.pid === undefined) return;
  try {
    // Negative PID → kill entire process group
    process.kill(-child.pid, signal);
  } catch {
    // Process may have already exited; try direct kill as fallback
    try {
      child.kill(signal);
    } catch {
      // Already gone
    }
  }
}

// ─── exec tool ───────────────────────────────────────────────────────────────

export const execTool: ToolDefinition = {
  name: 'exec',
  description:
    'Run a shell command. Returns { stdout, stderr, exitCode } when done, or ' +
    '{ sessionId } immediately when background=true.',
  parameters: {
    type: 'object',
    properties: {
      command: {
        type: 'string',
        description: 'Shell command to execute',
      },
      workdir: {
        type: 'string',
        description: 'Working directory (defaults to workspace dir)',
      },
      timeout: {
        type: 'number',
        description: 'Seconds before the process is killed (default 30)',
      },
      background: {
        type: 'boolean',
        description: 'If true, start the process in background and return sessionId immediately',
      },
    },
    required: ['command'],
  },

  async handler(params, context): Promise<ToolResult> {
    const command = params['command'] as string;
    const workdir = (params['workdir'] as string | undefined) ?? context.workspaceDir;
    const timeoutSec = (params['timeout'] as number | undefined) ?? 30;
    const background = (params['background'] as boolean | undefined) ?? false;

    if (background) {
      // Start and return immediately
      const sessionId = randomUUID();
      const session: BackgroundSession = {
        pid: undefined,
        command,
        stdout: '',
        stderr: '',
        exitCode: null,
        done: false,
        startedAt: Date.now(),
        waiters: [],
      };
      backgroundSessions.set(sessionId, session);

      const child = spawnProcess(command, workdir);
      session.pid = child.pid;

      child.stdout?.on('data', (data: Buffer) => {
        session.stdout += data.toString();
        const snapshot = session.stdout + session.stderr;
        // Notify any waiting poll callers
        for (const waiter of session.waiters.splice(0)) {
          waiter(snapshot);
        }
      });

      child.stderr?.on('data', (data: Buffer) => {
        session.stderr += data.toString();
        const snapshot = session.stdout + session.stderr;
        for (const waiter of session.waiters.splice(0)) {
          waiter(snapshot);
        }
      });

      child.on('close', (code) => {
        session.exitCode = code;
        session.done = true;
        const snapshot = session.stdout + session.stderr;
        for (const waiter of session.waiters.splice(0)) {
          waiter(snapshot);
        }
      });

      return { status: 'success', data: { sessionId } };
    }

    // Foreground execution with timeout
    return new Promise<ToolResult>((resolve) => {
      const child = spawnProcess(command, workdir);
      let stdout = '';
      let stderr = '';
      let timedOut = false;

      const timer = setTimeout(() => {
        timedOut = true;
        killProcessGroup(child);
      }, timeoutSec * 1000);

      child.stdout?.on('data', (data: Buffer) => {
        stdout += data.toString();
      });
      child.stderr?.on('data', (data: Buffer) => {
        stderr += data.toString();
      });

      child.on('close', (code) => {
        clearTimeout(timer);
        if (timedOut) {
          resolve({
            status: 'error',
            error: `Command timed out after ${timeoutSec}s`,
            data: { stdout, stderr },
          });
        } else {
          resolve({
            status: 'success',
            data: { stdout, stderr, exitCode: code },
          });
        }
      });

      child.on('error', (err) => {
        clearTimeout(timer);
        resolve({
          status: 'error',
          error: `Spawn error: ${err.message}`,
          data: { stdout, stderr },
        });
      });
    });
  },
};

// ─── process tool ─────────────────────────────────────────────────────────────

export const processTool: ToolDefinition = {
  name: 'process',
  description:
    'Manage background exec sessions. Actions: ' +
    'list (show running sessions), ' +
    'poll (wait up to timeout ms for new output), ' +
    'log (get all accumulated output), ' +
    'kill (terminate the process).',
  parameters: {
    type: 'object',
    properties: {
      action: {
        type: 'string',
        enum: ['list', 'poll', 'log', 'kill'],
        description: 'What to do with background sessions',
      },
      sessionId: {
        type: 'string',
        description: 'Background session ID (required for poll/log/kill)',
      },
      timeout: {
        type: 'number',
        description: 'Milliseconds to wait for new output in poll action (default 5000)',
      },
    },
    required: ['action'],
  },

  async handler(params): Promise<ToolResult> {
    const action = params['action'] as string;

    switch (action) {
      case 'list': {
        const sessions = [...backgroundSessions.entries()].map(([id, s]) => ({
          sessionId: id,
          command: s.command,
          pid: s.pid,
          done: s.done,
          exitCode: s.exitCode,
          startedAt: s.startedAt,
          outputLength: s.stdout.length + s.stderr.length,
        }));
        return { status: 'success', data: { sessions } };
      }

      case 'poll': {
        const sessionId = params['sessionId'] as string | undefined;
        if (!sessionId) {
          return { status: 'error', error: 'sessionId required for poll action' };
        }
        const session = backgroundSessions.get(sessionId);
        if (!session) {
          return { status: 'error', error: `No background session '${sessionId}'` };
        }

        if (session.done) {
          return {
            status: 'success',
            data: {
              stdout: session.stdout,
              stderr: session.stderr,
              exitCode: session.exitCode,
              done: true,
            },
          };
        }

        const timeoutMs = (params['timeout'] as number | undefined) ?? 5000;

        const output = await new Promise<string>((resolve) => {
          const timer = setTimeout(() => {
            // Remove this waiter on timeout
            const idx = session.waiters.indexOf(resolve);
            if (idx >= 0) session.waiters.splice(idx, 1);
            resolve(session.stdout + session.stderr);
          }, timeoutMs);

          session.waiters.push((out) => {
            clearTimeout(timer);
            resolve(out);
          });
        });

        return {
          status: 'success',
          data: {
            output,
            stdout: session.stdout,
            stderr: session.stderr,
            exitCode: session.exitCode,
            done: session.done,
          },
        };
      }

      case 'log': {
        const sessionId = params['sessionId'] as string | undefined;
        if (!sessionId) {
          return { status: 'error', error: 'sessionId required for log action' };
        }
        const session = backgroundSessions.get(sessionId);
        if (!session) {
          return { status: 'error', error: `No background session '${sessionId}'` };
        }
        return {
          status: 'success',
          data: {
            stdout: session.stdout,
            stderr: session.stderr,
            exitCode: session.exitCode,
            done: session.done,
          },
        };
      }

      case 'kill': {
        const sessionId = params['sessionId'] as string | undefined;
        if (!sessionId) {
          return { status: 'error', error: 'sessionId required for kill action' };
        }
        const session = backgroundSessions.get(sessionId);
        if (!session) {
          return { status: 'error', error: `No background session '${sessionId}'` };
        }
        if (!session.done && session.pid !== undefined) {
          try {
            // Kill entire process group (shell + children)
            process.kill(-session.pid, 'SIGKILL');
          } catch {
            try {
              process.kill(session.pid, 'SIGKILL');
            } catch {
              // Process may have already exited
            }
          }
        }
        backgroundSessions.delete(sessionId);
        return { status: 'success', data: { killed: true, sessionId } };
      }

      default:
        return {
          status: 'error',
          error: `Unknown action '${action}'. Valid: list, poll, log, kill`,
        };
    }
  },
};
