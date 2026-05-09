/**
 * src/tools/core/pty.ts
 *
 * Persistent PTY session tools: `pty_create`, `pty_send`, `pty_read`, `pty_list`, `pty_destroy`.
 *
 * Unlike `exec` (which spawns a fresh shell per command), PTY sessions are
 * persistent interactive terminals. Use cases:
 *   - SSH sessions to remote machines (RunPod, VPS, etc.)
 *   - Interactive REPLs (python, node, etc.)
 *   - Anything that needs stateful terminal interaction
 *
 * Each PTY session has:
 *   - A name (user-chosen, e.g. "runpod", "python-repl")
 *   - A scrollback buffer (last N bytes of output)
 *   - A node-pty pseudo-terminal with real TTY semantics
 *
 * Design:
 *   - Sessions persist for the lifetime of the Eta process
 *   - Output accumulates in a ring buffer (default 64KB per session)
 *   - `pty_read` returns new output since last read (cursor-based)
 *   - `pty_send` writes to stdin (with optional newline)
 *   - No shell injection concerns — these are fully interactive terminals
 */

import * as pty from 'node-pty';
import { writeFile, mkdir } from 'fs/promises';
import { join } from 'path';
import type { ToolDefinition, ToolContext, ToolResult } from '../types.js';
import { MessageReceivedEvent } from '../../core/event-types.js';

// ─── PTY Session State ────────────────────────────────────────────────────────

const MAX_SCROLLBACK = 64 * 1024; // 64KB per session

interface PtySession {
  name: string;
  process: pty.IPty;
  /** Full scrollback buffer */
  buffer: string;
  /** Cursor: byte offset of last read position */
  readCursor: number;
  /** Whether the process has exited */
  exited: boolean;
  exitCode: number | null;
  createdAt: number;
  /** The command that started this PTY */
  command: string;
}

/** Module-level map — shared across all pty tool invocations */
const ptySessions = new Map<string, PtySession>();

// ─── Helpers ──────────────────────────────────────────────────────────────────

function trimBuffer(session: PtySession): void {
  if (session.buffer.length > MAX_SCROLLBACK) {
    // Keep the last MAX_SCROLLBACK bytes, adjust cursor
    const excess = session.buffer.length - MAX_SCROLLBACK;
    session.buffer = session.buffer.slice(excess);
    session.readCursor = Math.max(0, session.readCursor - excess);
  }
}

/**
 * Strip common ANSI escape sequences from terminal output.
 * Keeps output readable for the model without raw escape codes.
 */
function stripAnsi(text: string): string {
  // ESC[ ... letter (CSI sequences: cursor movement, colors, etc.)
  // ESC] ... ST (OSC sequences: title setting, etc.)
  // ESC( and ESC) (character set selection)
  return text
    .replace(/\x1b\[[0-9;]*[A-Za-z]/g, '')      // CSI sequences
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '') // OSC sequences
    .replace(/\x1b[()][A-Z0-9]/g, '')             // Character set
    .replace(/\x1b[=>]/g, '')                      // Keypad mode
    .replace(/\r\n/g, '\n')                        // Normalize line endings
    .replace(/\r/g, '');                           // Remove bare CR
}

// ─── Output Helpers ──────────────────────────────────────────────────────────

const DEFAULT_MAX_CHARS = 4000;

/**
 * Write PTY output to a file, returning the path.
 * Files go to {workspaceDir}/.pty-output/{name}-{timestamp}.txt
 */
async function writeOutputFile(
  workspaceDir: string,
  sessionName: string,
  content: string,
): Promise<string> {
  const dir = join(workspaceDir, '.pty-output');
  await mkdir(dir, { recursive: true });
  const ts = new Date().toISOString().replace(/[:.]/g, '-');
  const filename = `${sessionName}-${ts}.txt`;
  const filePath = join(dir, filename);
  await writeFile(filePath, content, 'utf-8');
  // Return workspace-relative path
  return `.pty-output/${filename}`;
}

/**
 * Get the last N lines of a string.
 */
function tailLines(text: string, n: number): string {
  const lines = text.split('\n');
  if (lines.length <= n) return text;
  return lines.slice(-n).join('\n');
}

/**
 * Shape PTY output for the tool result, respecting maxChars/tail/toFile.
 * Returns { output, file?, truncated, totalChars, totalLines }.
 */
async function shapeOutput(
  raw: string,
  opts: { maxChars?: number; tail?: number; toFile?: boolean },
  workspaceDir: string | undefined,
  sessionName: string,
): Promise<{
  output: string;
  file?: string;
  truncated: boolean;
  totalChars: number;
  totalLines: number;
}> {
  const cleaned = stripAnsi(raw);
  const totalChars = cleaned.length;
  const totalLines = cleaned.split('\n').length;

  // toFile: write everything to file, return preview
  if (opts.toFile && workspaceDir) {
    const file = await writeOutputFile(workspaceDir, sessionName, cleaned);
    const preview = tailLines(cleaned, 20);
    return { output: preview, file, truncated: totalChars > preview.length, totalChars, totalLines };
  }

  // tail: return last N lines
  if (opts.tail !== undefined) {
    const tailed = tailLines(cleaned, opts.tail);
    return { output: tailed, truncated: totalChars > tailed.length, totalChars, totalLines };
  }

  // maxChars: if over limit, write to file + return tail
  const maxChars = opts.maxChars ?? DEFAULT_MAX_CHARS;
  if (totalChars > maxChars && workspaceDir) {
    const file = await writeOutputFile(workspaceDir, sessionName, cleaned);
    // Return the last maxChars as inline content
    const trimmed = cleaned.slice(-maxChars);
    return {
      output: `[truncated — full output: ${file} (${totalChars} chars, ${totalLines} lines)]\n${trimmed}`,
      file,
      truncated: true,
      totalChars,
      totalLines,
    };
  }

  return { output: cleaned, truncated: false, totalChars, totalLines };
}

// ─── Tool Definitions ─────────────────────────────────────────────────────────

export function ptyCreateTool(): ToolDefinition {
  return {
    name: 'pty_create',
    description:
      'Create a persistent PTY (pseudo-terminal) session. Use for SSH connections, ' +
      'interactive REPLs, or any stateful terminal work. The session persists until ' +
      'explicitly destroyed or the runtime restarts. Returns the session name.',
    parameters: {
      type: 'object',
      properties: {
        name: {
          type: 'string',
          description:
            'Unique name for this session (e.g. "runpod", "python"). ' +
            'Used to reference the session in pty_send/pty_read/pty_destroy.',
        },
        command: {
          type: 'string',
          description:
            'Command to start the PTY with. Default: "/bin/bash". ' +
            'For SSH: "ssh root@host -p port -i ~/.ssh/key -o StrictHostKeyChecking=no"',
        },
        cols: {
          type: 'number',
          description: 'Terminal width in columns. Default: 120.',
        },
        rows: {
          type: 'number',
          description: 'Terminal height in rows. Default: 40.',
        },
        cwd: {
          type: 'string',
          description: 'Working directory for the PTY process. Default: home directory.',
        },
      },
      required: ['name'],
    },
    async handler(params): Promise<ToolResult> {
      try {
        const name = params['name'] as string;
        const command = (params['command'] as string | undefined) ?? '/bin/bash';
        const cols = (params['cols'] as number | undefined) ?? 120;
        const rows = (params['rows'] as number | undefined) ?? 40;
        const cwd = (params['cwd'] as string | undefined) ?? process.env.HOME ?? '/tmp';

        if (ptySessions.has(name)) {
          return {
            status: 'error',
            error: `PTY session '${name}' already exists. Use pty_destroy first, or choose a different name.`,
          };
        }

        // Parse command into shell + args for node-pty
        // node-pty wants (file, args[], options) not a shell string
        const parts = command.match(/(?:[^\s"']+|"[^"]*"|'[^']*')+/g) ?? [command];
        const file = parts[0]!;
        const args = parts.slice(1).map(a => a.replace(/^["']|["']$/g, ''));

        const proc = pty.spawn(file, args, {
          name: 'xterm-256color',
          cols,
          rows,
          cwd,
          env: process.env as Record<string, string>,
        });

        const session: PtySession = {
          name,
          process: proc,
          buffer: '',
          readCursor: 0,
          exited: false,
          exitCode: null,
          createdAt: Date.now(),
          command,
        };

        // Accumulate output
        proc.onData((data: string) => {
          session.buffer += data;
          trimBuffer(session);
        });

        proc.onExit(({ exitCode }) => {
          session.exited = true;
          session.exitCode = exitCode;
          session.buffer += `\n[PTY exited with code ${exitCode}]\n`;
        });

        ptySessions.set(name, session);

        return {
          status: 'success',
          data: {
            name,
            command,
            pid: proc.pid,
            message: `PTY session '${name}' created. Use pty_send to interact, pty_read to get output.`,
          },
        };
      } catch (err) {
        return { status: 'error', error: String(err) };
      }
    },
  };
}

export function ptySendTool(): ToolDefinition {
  return {
    name: 'pty_send',
    description:
      'Send input to a persistent PTY session. Writes to the terminal stdin. ' +
      'A newline is appended by default (like pressing Enter). ' +
      'Use noNewline=true for partial input or special key sequences. ' +
      'Output is capped at maxChars (default 4000); excess is written to a file.',
    parameters: {
      type: 'object',
      properties: {
        name: {
          type: 'string',
          description: 'Name of the PTY session to send input to.',
        },
        input: {
          type: 'string',
          description: 'Text to send to the terminal stdin.',
        },
        noNewline: {
          type: 'boolean',
          description: 'If true, do NOT append a newline after the input. Default: false.',
        },
        maxChars: {
          type: 'number',
          description: 'Maximum characters to return inline. Excess is saved to a file. Default: 4000.',
        },
        waitMs: {
          type: 'number',
          description: 'How long to wait for output after sending (ms). Default: 500. Max: 30000.',
        },
      },
      required: ['name', 'input'],
    },
    async handler(params, context): Promise<ToolResult> {
      try {
        const name = params['name'] as string;
        const input = params['input'] as string;
        const noNewline = (params['noNewline'] as boolean | undefined) ?? false;
        const maxChars = params['maxChars'] as number | undefined;
        const sendWaitMs = Math.min((params['waitMs'] as number | undefined) ?? 500, 30000);

        const session = ptySessions.get(name);
        if (!session) {
          return {
            status: 'error',
            error: `PTY session '${name}' not found. Available: ${[...ptySessions.keys()].join(', ') || 'none'}`,
          };
        }

        if (session.exited) {
          return {
            status: 'error',
            error: `PTY session '${name}' has exited (code ${session.exitCode}). Create a new one.`,
          };
        }

        const data = noNewline ? input : input + '\n';
        session.process.write(data);

        // Wait for output to arrive
        await new Promise(resolve => setTimeout(resolve, sendWaitMs));

        // Return any new output since last read
        const newOutput = session.buffer.slice(session.readCursor);
        session.readCursor = session.buffer.length;

        const shaped = await shapeOutput(
          newOutput,
          { maxChars },
          context?.workspaceDir,
          name,
        );

        return {
          status: 'success',
          data: {
            sent: input,
            ...shaped,
            exited: session.exited,
          },
        };
      } catch (err) {
        return { status: 'error', error: String(err) };
      }
    },
  };
}

export function ptyReadTool(): ToolDefinition {
  return {
    name: 'pty_read',
    description:
      'Read new output from a PTY session since the last read. ' +
      'Returns only the unread portion. Use wait=true to block briefly if no new output yet. ' +
      'Use full=true to get the entire scrollback buffer. ' +
      'Output is capped at maxChars (default 4000); excess is saved to a file. ' +
      'Use tail=N to get only the last N lines. Use toFile=true to write all output to a file.',
    parameters: {
      type: 'object',
      properties: {
        name: {
          type: 'string',
          description: 'Name of the PTY session to read from.',
        },
        wait: {
          type: 'boolean',
          description: 'If true, wait up to 3 seconds for new output before returning. Default: false.',
        },
        waitMs: {
          type: 'number',
          description: 'Custom wait time in milliseconds (max 30000). Overrides wait=true default.',
        },
        full: {
          type: 'boolean',
          description: 'If true, return the entire scrollback buffer, not just new output. Default: false.',
        },
        maxChars: {
          type: 'number',
          description: 'Maximum characters to return inline. Excess is saved to a file. Default: 4000. Set to 0 for unlimited.',
        },
        tail: {
          type: 'number',
          description: 'Return only the last N lines of output.',
        },
        toFile: {
          type: 'boolean',
          description: 'Write all output to a file, return only the path and a preview (last 20 lines). Default: false.',
        },
      },
      required: ['name'],
    },
    async handler(params, context): Promise<ToolResult> {
      try {
        const name = params['name'] as string;
        const wait = (params['wait'] as boolean | undefined) ?? false;
        const waitMs = Math.min((params['waitMs'] as number | undefined) ?? 3000, 30000);
        const full = (params['full'] as boolean | undefined) ?? false;
        const maxChars = params['maxChars'] as number | undefined;
        const tail = params['tail'] as number | undefined;
        const toFile = (params['toFile'] as boolean | undefined) ?? false;

        const session = ptySessions.get(name);
        if (!session) {
          return {
            status: 'error',
            error: `PTY session '${name}' not found. Available: ${[...ptySessions.keys()].join(', ') || 'none'}`,
          };
        }

        // Determine raw content to shape
        let raw: string;

        if (full) {
          raw = session.buffer;
          session.readCursor = session.buffer.length;
        } else {
          // Check for new output
          raw = session.buffer.slice(session.readCursor);

          if (!raw && wait && !session.exited) {
            // Poll for new output
            const deadline = Date.now() + waitMs;
            while (Date.now() < deadline) {
              await new Promise(resolve => setTimeout(resolve, 200));
              raw = session.buffer.slice(session.readCursor);
              if (raw) break;
            }
          }

          session.readCursor = session.buffer.length;
        }

        // maxChars=0 means unlimited (no auto-truncation)
        const effectiveMaxChars = maxChars === 0 ? Infinity : maxChars;

        const shaped = await shapeOutput(
          raw,
          { maxChars: effectiveMaxChars, tail, toFile },
          context?.workspaceDir,
          name,
        );

        return {
          status: 'success',
          data: {
            ...shaped,
            exited: session.exited,
            exitCode: session.exitCode,
          },
        };
      } catch (err) {
        return { status: 'error', error: String(err) };
      }
    },
  };
}

export function ptyListTool(): ToolDefinition {
  return {
    name: 'pty_list',
    description: 'List all active PTY sessions with their status.',
    parameters: {
      type: 'object',
      properties: {},
      required: [],
    },
    async handler(): Promise<ToolResult> {
      const sessions = [...ptySessions.entries()].map(([name, s]) => ({
        name,
        command: s.command,
        pid: s.process.pid,
        exited: s.exited,
        exitCode: s.exitCode,
        bufferSize: s.buffer.length,
        unreadBytes: s.buffer.length - s.readCursor,
        uptimeMs: Date.now() - s.createdAt,
      }));

      return {
        status: 'success',
        data: { sessions, count: sessions.length },
      };
    },
  };
}

export function ptyDestroyTool(): ToolDefinition {
  return {
    name: 'pty_destroy',
    description: 'Destroy a PTY session, killing the process and freeing resources.',
    parameters: {
      type: 'object',
      properties: {
        name: {
          type: 'string',
          description: 'Name of the PTY session to destroy.',
        },
      },
      required: ['name'],
    },
    async handler(params): Promise<ToolResult> {
      try {
        const name = params['name'] as string;

        const session = ptySessions.get(name);
        if (!session) {
          return {
            status: 'error',
            error: `PTY session '${name}' not found. Available: ${[...ptySessions.keys()].join(', ') || 'none'}`,
          };
        }

        if (!session.exited) {
          session.process.kill();
        }

        ptySessions.delete(name);

        return {
          status: 'success',
          data: {
            name,
            message: `PTY session '${name}' destroyed.`,
          },
        };
      } catch (err) {
        return { status: 'error', error: String(err) };
      }
    },
  };
}

// ─── pty_wait ─────────────────────────────────────────────────────────────────

export function ptyWaitTool(): ToolDefinition {
  return {
    name: 'pty_wait',
    description:
      'Wait for a PTY session to produce specific output or exit. Blocks until ' +
      'a regex pattern is matched in new output, the process exits, or the timeout ' +
      'is reached. Yields early if an inbound message arrives (so the model can ' +
      'respond to the human). Returns all new output accumulated during the wait. ' +
      'Use this instead of polling pty_read for long-running commands.',
    parameters: {
      type: 'object',
      properties: {
        name: {
          type: 'string',
          description: 'Name of the PTY session to wait on.',
        },
        pattern: {
          type: 'string',
          description:
            'Regex pattern to match in new output. Wait ends when this pattern ' +
            'appears. Omit to wait until exit or timeout only. ' +
            'Examples: "\\\\$" (shell prompt), "done", "error|failed"',
        },
        timeout: {
          type: 'number',
          description:
            'Max seconds to wait (default 300). Process keeps running if exceeded.',
        },
        maxChars: {
          type: 'number',
          description:
            'Maximum characters to return inline. Excess saved to file. Default: 4000.',
        },
      },
      required: ['name'],
    },
    async handler(params, context): Promise<ToolResult> {
      try {
        const name = params['name'] as string;
        const patternStr = params['pattern'] as string | undefined;
        const timeout = (params['timeout'] as number | undefined) ?? 300;
        const maxChars = params['maxChars'] as number | undefined;

        const session = ptySessions.get(name);
        if (!session) {
          return {
            status: 'error',
            error: `PTY session '${name}' not found. Available: ${[...ptySessions.keys()].join(', ') || 'none'}`,
          };
        }

        // Already exited — return remaining output
        if (session.exited) {
          const raw = session.buffer.slice(session.readCursor);
          session.readCursor = session.buffer.length;
          const shaped = await shapeOutput(raw, { maxChars }, context?.workspaceDir, name);
          return {
            status: 'success',
            data: {
              ...shaped,
              exited: true,
              exitCode: session.exitCode,
              reason: 'already_exited',
            },
          };
        }

        const pattern = patternStr ? new RegExp(patternStr) : null;

        // Record where we start reading from
        const startCursor = session.readCursor;

        return new Promise<ToolResult>((resolve) => {
          let resolved = false;

          const finish = async (reason: string) => {
            if (resolved) return;
            resolved = true;
            clearInterval(poller);
            clearTimeout(timer);
            unsub();

            const raw = session.buffer.slice(startCursor);
            session.readCursor = session.buffer.length;
            const shaped = await shapeOutput(raw, { maxChars }, context?.workspaceDir, name);
            resolve({
              status: 'success',
              data: {
                ...shaped,
                exited: session.exited,
                exitCode: session.exitCode,
                reason,
              },
            });
          };

          // Timeout
          const timer = setTimeout(() => finish('timeout'), timeout * 1000);

          // Yield on inbound message (same pattern as exec_wait)
          const rawSessionKey = context.sessionKey.replace(/^main:/, '');
          const unsub = context.bus.subscribe(
            MessageReceivedEvent,
            (evt) => {
              if (evt.passive) return;
              finish('inbound_message');
            },
            50,
            rawSessionKey,
          );

          // Poll buffer for pattern match or exit
          const poller = setInterval(() => {
            // Check for exit
            if (session.exited) {
              finish('exited');
              return;
            }

            // Check for pattern match in new output
            if (pattern) {
              const newOutput = stripAnsi(session.buffer.slice(startCursor));
              if (pattern.test(newOutput)) {
                finish('pattern_matched');
                return;
              }
            }
          }, 500);
        });
      } catch (err) {
        return { status: 'error', error: String(err) };
      }
    },
  };
}

// ─── Export all tools ─────────────────────────────────────────────────────────

export function createPtyTools(): ToolDefinition[] {
  return [
    ptyCreateTool(),
    ptySendTool(),
    ptyReadTool(),
    ptyWaitTool(),
    ptyListTool(),
    ptyDestroyTool(),
  ];
}
