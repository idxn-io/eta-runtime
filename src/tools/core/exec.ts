/**
 * src/tools/core/exec.ts
 *
 * Shell execution tools — always-async, session-scoped, interruptible.
 *
 * All exec calls are non-blocking:
 *   exec(command, name?) → spawns process, returns taskId immediately
 *   exec_read(taskId, offset?, limit?) → reads buffered output from offset
 *   exec_kill(taskId) → kills the process
 *   exec_list() → shows all tasks for the current session
 *
 * Output is logged to disk under exec_logs/{session}/{timestamp}-{name}.log
 * so it survives process death, compaction, and restarts.
 *
 * The ExecProcessComponent on SessionStateStore is the single source of truth
 * for active/recent processes in a session.
 *
 * Security note: No shell injection protection — single trusted user.
 */

import { spawn, type ChildProcess } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import type { ToolDefinition, ToolResult, ToolContext } from '../types.js';
import { MessageReceivedEvent } from '../../core/event-types.js';

// ─── Types ────────────────────────────────────────────────────────────────────

export interface ExecProcess {
  taskId: string;
  name: string;
  pid: number | undefined;
  command: string;
  status: 'running' | 'exited' | 'killed' | 'timeout';
  exitCode: number | null;
  logPath: string;
  startedAt: number;
  endedAt: number | null;
  /** In-memory output buffer (append-only) */
  buffer: string;
  /** Reference to the child process (null after exit) */
  child: ChildProcess | null;
  /** Timeout timer handle */
  timeoutTimer: ReturnType<typeof setTimeout> | null;
}

export interface ExecProcessComponent {
  processes: Map<string, ExecProcess>;
}

// ─── Process Registry ─────────────────────────────────────────────────────────

/**
 * Module-level registry of all active exec processes across all sessions.
 * Keyed by taskId for fast lookup from exec_read/exec_kill.
 * The ExecProcessComponent on SessionStateStore maps session → taskIds.
 */
const allProcesses = new Map<string, ExecProcess>();

/** Session → ExecProcessComponent mapping (module-level, shared) */
const sessionComponents = new Map<string, ExecProcessComponent>();

/**
 * Get or create the ExecProcessComponent for a session.
 */
function getComponent(sessionKey: string): ExecProcessComponent {
  let comp = sessionComponents.get(sessionKey);
  if (!comp) {
    comp = { processes: new Map() };
    sessionComponents.set(sessionKey, comp);
  }
  return comp;
}

/**
 * Get an ExecProcessComponent for external consumers (e.g., dashboard, /stop handler).
 */
export function getExecComponent(sessionKey: string): ExecProcessComponent | undefined {
  return sessionComponents.get(sessionKey);
}

/**
 * Kill all running processes for a session (called by /stop, cleanup, etc.)
 */
export function killAllForSession(sessionKey: string): number {
  const comp = sessionComponents.get(sessionKey);
  if (!comp) return 0;
  let killed = 0;
  for (const proc of comp.processes.values()) {
    if (proc.status === 'running' && proc.child) {
      killProcessGroup(proc.child);
      proc.status = 'killed';
      proc.endedAt = Date.now();
      proc.child = null;
      if (proc.timeoutTimer) {
        clearTimeout(proc.timeoutTimer);
        proc.timeoutTimer = null;
      }
      killed++;
    }
  }
  return killed;
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

function spawnProcess(command: string, workdir: string): ChildProcess {
  return spawn(command, { shell: true, cwd: workdir, detached: true });
}

function killProcessGroup(child: ChildProcess, signal: NodeJS.Signals = 'SIGKILL'): void {
  if (child.pid === undefined) return;
  try {
    process.kill(-child.pid, signal);
  } catch {
    try {
      child.kill(signal);
    } catch {
      // Already gone
    }
  }
}

/**
 * Sanitize a session key for use as a directory name.
 * telegram:123456789 → telegram-123456789
 * main:telegram:-1001234567890 → main-telegram--1001234567890
 */
function sanitizeSessionDir(sessionKey: string): string {
  return sessionKey.replace(/:/g, '-');
}

/**
 * Generate a timestamp prefix for log files: YYYYMMDD-HHmmss
 */
function timestampPrefix(): string {
  const now = new Date();
  const y = now.getFullYear();
  const mo = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  const h = String(now.getHours()).padStart(2, '0');
  const mi = String(now.getMinutes()).padStart(2, '0');
  const s = String(now.getSeconds()).padStart(2, '0');
  return `${y}${mo}${d}-${h}${mi}${s}`;
}

/**
 * Auto-generate a short name from a command if none provided.
 */
function autoName(command: string): string {
  // Take the first word/binary name, strip paths
  const firstWord = command.trim().split(/\s+/)[0];
  const base = path.basename(firstWord);
  // Sanitize for filename
  return base.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 30) || 'cmd';
}

// ─── exec tool ───────────────────────────────────────────────────────────────

export const execTool: ToolDefinition = {
  name: 'exec',
  description:
    'Run a shell command asynchronously. Returns { taskId, status } immediately. ' +
    'Use exec_read to get output, exec_kill to terminate, exec_list to see all tasks.',
  parameters: {
    type: 'object',
    properties: {
      command: {
        type: 'string',
        description: 'Shell command to execute',
      },
      name: {
        type: 'string',
        description: 'Human-readable name for this task (e.g. "npm-build"). Auto-generated if omitted.',
      },
      workdir: {
        type: 'string',
        description: 'Working directory (defaults to workspace dir)',
      },
      timeout: {
        type: 'number',
        description: 'Seconds before the process is killed (default 30)',
      },
    },
    required: ['command'],
  },

  async handler(params, context): Promise<ToolResult> {
    const command = params['command'] as string;
    const workdir = (params['workdir'] as string | undefined) ?? context.workspaceDir;
    const timeoutSec = (params['timeout'] as number | undefined) ?? 30;
    const name = (params['name'] as string | undefined) ?? autoName(command);

    const sessionKey = context.sessionKey;
    const comp = getComponent(sessionKey);

    // Build log path: exec_logs/{session}/{timestamp}-{name}.log
    const sessionDir = sanitizeSessionDir(sessionKey);
    const logDir = path.join(context.workspaceDir, 'exec_logs', sessionDir);
    fs.mkdirSync(logDir, { recursive: true });
    const logFile = path.join(logDir, `${timestampPrefix()}-${name}.log`);

    // Create the task ID — use name, but disambiguate if already active
    let taskId = name;
    if (allProcesses.has(taskId) && allProcesses.get(taskId)!.status === 'running') {
      taskId = `${name}-${Date.now().toString(36).slice(-4)}`;
    }

    const proc: ExecProcess = {
      taskId,
      name,
      pid: undefined,
      command,
      status: 'running',
      exitCode: null,
      logPath: logFile,
      startedAt: Date.now(),
      endedAt: null,
      buffer: '',
      child: null,
      timeoutTimer: null,
    };

    // Register before spawning
    allProcesses.set(taskId, proc);
    comp.processes.set(taskId, proc);

    // Spawn
    const child = spawnProcess(command, workdir);
    proc.child = child;
    proc.pid = child.pid;

    // Write header to log file
    const header = `# Task: ${taskId}\n# Command: ${command}\n# Started: ${new Date().toISOString()}\n# PID: ${child.pid}\n---\n`;
    fs.writeFileSync(logFile, header);

    // Stream output to buffer and log file
    const logFd = fs.openSync(logFile, 'a');

    child.stdout?.on('data', (data: Buffer) => {
      const text = data.toString();
      proc.buffer += text;
      fs.writeSync(logFd, text);
    });

    child.stderr?.on('data', (data: Buffer) => {
      const text = data.toString();
      proc.buffer += text;
      fs.writeSync(logFd, text);
    });

    child.on('close', (code) => {
      proc.exitCode = code;
      if (proc.status === 'running') {
        proc.status = 'exited';
      }
      proc.endedAt = Date.now();
      proc.child = null;
      if (proc.timeoutTimer) {
        clearTimeout(proc.timeoutTimer);
        proc.timeoutTimer = null;
      }

      // Write footer to log
      const footer = `\n---\n# Exited: ${new Date().toISOString()}\n# Exit code: ${code}\n# Status: ${proc.status}\n`;
      fs.writeSync(logFd, footer);
      fs.closeSync(logFd);
    });

    child.on('error', (err) => {
      proc.buffer += `\n[spawn error: ${err.message}]\n`;
      proc.status = 'exited';
      proc.exitCode = -1;
      proc.endedAt = Date.now();
      proc.child = null;
      if (proc.timeoutTimer) {
        clearTimeout(proc.timeoutTimer);
        proc.timeoutTimer = null;
      }
      try {
        fs.writeSync(logFd, `\n[spawn error: ${err.message}]\n`);
        fs.closeSync(logFd);
      } catch {
        // Best effort
      }
    });

    // Set timeout
    proc.timeoutTimer = setTimeout(() => {
      if (proc.status === 'running' && proc.child) {
        killProcessGroup(proc.child);
        proc.status = 'timeout';
        proc.endedAt = Date.now();
        proc.child = null;
        proc.buffer += `\n[killed: timeout after ${timeoutSec}s]\n`;
      }
    }, timeoutSec * 1000);

    return {
      status: 'success',
      data: {
        taskId,
        pid: child.pid,
        status: 'running',
        logPath: logFile,
      },
    };
  },
};

// ─── exec_read tool ──────────────────────────────────────────────────────────

export const execReadTool: ToolDefinition = {
  name: 'exec_read',
  description:
    'Read output from a running or completed exec task. Returns stdout/stderr from ' +
    'the given offset, plus the new offset for subsequent reads. If the process has ' +
    'exited, also returns exitCode.',
  parameters: {
    type: 'object',
    properties: {
      taskId: {
        type: 'string',
        description: 'Task ID returned by exec',
      },
      offset: {
        type: 'number',
        description: 'Character offset to read from (default 0). Negative values read from the end (e.g. -1000 = last 1000 chars).',
      },
      limit: {
        type: 'number',
        description: 'Maximum characters to return (default 4096)',
      },
    },
    required: ['taskId'],
  },

  async handler(params): Promise<ToolResult> {
    const taskId = params['taskId'] as string;
    const rawOffset = (params['offset'] as number | undefined) ?? 0;
    const limit = (params['limit'] as number | undefined) ?? 4096;

    const proc = allProcesses.get(taskId);
    if (!proc) {
      return { status: 'error', error: `No task '${taskId}'. Use exec_list to see available tasks.` };
    }

    // Negative offset = N characters from end (like tail)
    const offset = rawOffset < 0
      ? Math.max(0, proc.buffer.length + rawOffset)
      : rawOffset;

    const output = proc.buffer.slice(offset, offset + limit);
    const newOffset = offset + output.length;
    const hasMore = newOffset < proc.buffer.length;

    const data: Record<string, unknown> = {
      taskId,
      output,
      offset: newOffset,
      hasMore,
      totalLength: proc.buffer.length,
      status: proc.status,
      runtime: `${Math.round(((proc.endedAt ?? Date.now()) - proc.startedAt) / 1000)}s`,
    };

    if (proc.status !== 'running') {
      data.exitCode = proc.exitCode;
    }

    return { status: 'success', data };
  },
};

// ─── exec_kill tool ──────────────────────────────────────────────────────────

export const execKillTool: ToolDefinition = {
  name: 'exec_kill',
  description: 'Kill a running exec task.',
  parameters: {
    type: 'object',
    properties: {
      taskId: {
        type: 'string',
        description: 'Task ID to kill',
      },
    },
    required: ['taskId'],
  },

  async handler(params): Promise<ToolResult> {
    const taskId = params['taskId'] as string;
    const proc = allProcesses.get(taskId);
    if (!proc) {
      return { status: 'error', error: `No task '${taskId}'` };
    }

    if (proc.status === 'running' && proc.child) {
      killProcessGroup(proc.child);
      proc.status = 'killed';
      proc.endedAt = Date.now();
      proc.child = null;
      if (proc.timeoutTimer) {
        clearTimeout(proc.timeoutTimer);
        proc.timeoutTimer = null;
      }
      proc.buffer += `\n[killed by user]\n`;
    }

    return {
      status: 'success',
      data: {
        taskId,
        status: proc.status,
        exitCode: proc.exitCode,
        runtime: `${Math.round(((proc.endedAt ?? Date.now()) - proc.startedAt) / 1000)}s`,
      },
    };
  },
};

// ─── exec_list tool ──────────────────────────────────────────────────────────

export const execListTool: ToolDefinition = {
  name: 'exec_list',
  description: 'List all exec tasks for the current session (running and recent).',
  parameters: {
    type: 'object',
    properties: {},
    required: [],
  },

  async handler(_params, context): Promise<ToolResult> {
    const comp = sessionComponents.get(context.sessionKey);
    if (!comp || comp.processes.size === 0) {
      return { status: 'success', data: { tasks: [] } };
    }

    const tasks = [...comp.processes.values()].map((p) => ({
      taskId: p.taskId,
      name: p.name,
      command: p.command.length > 80 ? p.command.slice(0, 80) + '...' : p.command,
      pid: p.pid,
      status: p.status,
      exitCode: p.exitCode,
      runtime: `${Math.round(((p.endedAt ?? Date.now()) - p.startedAt) / 1000)}s`,
      logPath: p.logPath,
    }));

    return { status: 'success', data: { tasks } };
  },
};

// ─── exec_wait tool ──────────────────────────────────────────────────────────

/**
 * Helper to build the wait result from a finished (or still-running) process.
 */
function makeWaitResult(proc: ExecProcess, tailChars: number): ToolResult {
  const output = proc.buffer.length > tailChars
    ? proc.buffer.slice(-tailChars)
    : proc.buffer;
  return {
    status: proc.exitCode === 0 ? 'success' : 'error',
    data: {
      taskId: proc.taskId,
      status: proc.status,
      exitCode: proc.exitCode,
      runtime: `${Math.round(((proc.endedAt ?? Date.now()) - proc.startedAt) / 1000)}s`,
      output,
      outputTruncated: proc.buffer.length > tailChars,
      totalOutputLength: proc.buffer.length,
    },
    error: proc.exitCode !== 0 ? `Process exited with code ${proc.exitCode}` : undefined,
  };
}

export const execWaitTool: ToolDefinition = {
  name: 'exec_wait',
  description:
    'Wait for a running exec task to complete. Blocks until the process exits ' +
    'or the wait timeout is reached. Returns the final output. The process is ' +
    'NOT killed if the wait times out — use exec_kill for that. ' +
    'Use this instead of polling exec_read for long-running tasks.',
  parameters: {
    type: 'object',
    properties: {
      taskId: {
        type: 'string',
        description: 'Task ID to wait for',
      },
      timeout: {
        type: 'number',
        description: 'Max seconds to wait (default 300). Process keeps running if exceeded.',
      },
      tailChars: {
        type: 'number',
        description: 'Characters of output to return from end (default 10000)',
      },
    },
    required: ['taskId'],
  },

  async handler(params, context): Promise<ToolResult> {
    const taskId = params['taskId'] as string;
    const timeout = (params['timeout'] as number | undefined) ?? 300;
    const tailChars = (params['tailChars'] as number | undefined) ?? 10000;

    const proc = allProcesses.get(taskId);
    if (!proc) {
      return { status: 'error', error: `No task '${taskId}'. Use exec_list to see available tasks.` };
    }

    // Already done — return immediately
    if (proc.status !== 'running') {
      return makeWaitResult(proc, tailChars);
    }

    // Process handle lost but status says running — return what we have
    if (!proc.child) {
      return makeWaitResult(proc, tailChars);
    }

    // Wait for exit, timeout, or inbound message (yield to human)
    return new Promise<ToolResult>((resolve) => {
      let resolved = false;

      const cleanup = () => {
        clearTimeout(timer);
        unsub();
      };

      const timer = setTimeout(() => {
        if (resolved) return;
        resolved = true;
        unsub();
        resolve({
          status: 'success',
          data: {
            taskId,
            status: 'still_running',
            runtime: `${Math.round((Date.now() - proc.startedAt) / 1000)}s`,
            output: proc.buffer.slice(-tailChars),
            outputTruncated: proc.buffer.length > tailChars,
            totalOutputLength: proc.buffer.length,
            message: `Wait timed out after ${timeout}s. Process still running. ` +
              `Use exec_wait again, exec_read to check, or exec_kill to stop.`,
          },
        });
      }, timeout * 1000);

      // Yield early if an inbound message arrives for this session.
      // This lets the model respond to the human instead of blocking
      // until a long-running process finishes.
      //
      // Note: context.sessionKey is "main:telegram:X" but the raw
      // MessageReceivedEvent from channel plugins uses "telegram:X"
      // (the runtime adds the "main:" prefix after dispatch).
      // Subscribe to the raw channel key so the bus filter matches.
      const rawSessionKey = context.sessionKey.replace(/^main:/, '');

      const unsub = context.bus.subscribe(
        MessageReceivedEvent,
        (evt) => {
          // Don't yield for passive messages (bot relays in group chats)
          if (evt.passive) return;
          if (resolved) return;
          resolved = true;
          cleanup();
          resolve({
            status: 'success',
            data: {
              taskId,
              status: 'still_running',
              runtime: `${Math.round((Date.now() - proc.startedAt) / 1000)}s`,
              output: proc.buffer.slice(-tailChars),
              outputTruncated: proc.buffer.length > tailChars,
              totalOutputLength: proc.buffer.length,
              interruptedBy: 'inbound_message',
              message: 'Inbound message received — yielding. Process still running.',
            },
          });
        },
        50,
        rawSessionKey,
      );

      proc.child!.on('close', () => {
        if (resolved) return;
        resolved = true;
        cleanup();
        resolve(makeWaitResult(proc, tailChars));
      });
    });
  },
};

// ─── Legacy compatibility ─────────────────────────────────────────────────────

/**
 * For backward compat — the old `process` tool's `backgroundSessions` map.
 * New code should use the component model instead.
 */
export const backgroundSessions = allProcesses;
