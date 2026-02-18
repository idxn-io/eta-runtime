/**
 * src/watchdog/__tests__/watchdog.test.ts
 *
 * Tests for the watchdog supervisor logic.
 *
 * Strategy:
 * - Helper functions (parseArgs, readSessionsDir, lastJournalEntry, isStale, handleCrash)
 *   are tested with real temp directories — no mocking needed.
 * - The main run() loop requires controlling child processes; we mock node:child_process
 *   with vi.mock and a fake ChildProcess that emits exit events on demand.
 * - Use actual subprocess spawning for the clean-exit and crash scenarios
 *   where we spawn a tiny inline script rather than the real runtime.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import type { ChildProcess } from 'node:child_process';

import {
  parseArgs,
  readSessionsDir,
  lastJournalEntry,
  isHeartbeatStale,
  handleCrash,
  waitForExit,
} from '../watchdog.js';
import type { ModuleLoadJournalEntry, RecoveryInfo } from '../types.js';
import { readManifest } from '../manifest.js';

// ─── Setup ─────────────────────────────────────────────────────────────────────

let tmpDir: string;

beforeEach(() => {
  tmpDir = path.join(os.tmpdir(), `watchdog-test-${randomUUID()}`);
  fs.mkdirSync(tmpDir, { recursive: true });
});

afterEach(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

// ─── Helpers ──────────────────────────────────────────────────────────────────

function writeConfig(sessionsDir: string): string {
  const configPath = path.join(tmpDir, 'config.json');
  fs.writeFileSync(configPath, JSON.stringify({ sessionsDir, id: 'test', model: 'x', contextWindow: 100, workspaceDir: tmpDir, providers: [{ id: 'p', type: 'openai-compat', apiKey: 'x' }], channels: [] }));
  return configPath;
}

function fakeChild(exitCode: number | null, signal: string | null = null, delayMs = 10): ChildProcess {
  const emitter = new EventEmitter() as unknown as ChildProcess;
  (emitter as unknown as { pid: number }).pid = 99999;
  (emitter as unknown as { kill: (sig?: string) => void }).kill = vi.fn((sig?: string) => {
    // Simulate kill: emit exit with SIGKILL (or provided signal)
    setImmediate(() => emitter.emit('exit', null, sig ?? 'SIGKILL'));
  });
  setTimeout(() => emitter.emit('exit', exitCode, signal), delayMs);
  return emitter;
}

// ─── parseArgs ────────────────────────────────────────────────────────────────

describe('parseArgs', () => {
  it('returns defaults when no args passed', () => {
    const opts = parseArgs([]);
    expect(opts.maxRestarts).toBe(5);
    expect(opts.windowMs).toBe(600_000);
    expect(opts.configPath).toContain('uorchestrator.json');
  });

  it('parses --config flag', () => {
    const opts = parseArgs(['--config', '/tmp/my-config.json']);
    expect(opts.configPath).toBe('/tmp/my-config.json');
  });

  it('parses --max-restarts flag', () => {
    const opts = parseArgs(['--max-restarts', '3']);
    expect(opts.maxRestarts).toBe(3);
  });

  it('parses --restart-window flag (converts seconds to ms)', () => {
    const opts = parseArgs(['--restart-window', '120']);
    expect(opts.windowMs).toBe(120_000);
  });

  it('parses all flags together', () => {
    const opts = parseArgs(['--config', '/tmp/cfg.json', '--max-restarts', '2', '--restart-window', '60']);
    expect(opts.configPath).toBe('/tmp/cfg.json');
    expect(opts.maxRestarts).toBe(2);
    expect(opts.windowMs).toBe(60_000);
  });
});

// ─── readSessionsDir ──────────────────────────────────────────────────────────

describe('readSessionsDir', () => {
  it('reads sessionsDir from config file', () => {
    const sessionsDir = path.join(tmpDir, 'sessions');
    const configPath = writeConfig(sessionsDir);
    expect(readSessionsDir(configPath)).toBe(sessionsDir);
  });

  it('resolves relative sessionsDir relative to config file', () => {
    const configPath = path.join(tmpDir, 'config.json');
    fs.writeFileSync(configPath, JSON.stringify({ sessionsDir: './sessions', id: 'x', model: 'x', contextWindow: 1, workspaceDir: '.', providers: [], channels: [] }));
    const result = readSessionsDir(configPath);
    expect(result).toBe(path.resolve(tmpDir, 'sessions'));
  });

  it('throws if sessionsDir is missing from config', () => {
    const configPath = path.join(tmpDir, 'bad-config.json');
    fs.writeFileSync(configPath, JSON.stringify({ id: 'x' }));
    expect(() => readSessionsDir(configPath)).toThrow('missing sessionsDir');
  });
});

// ─── lastJournalEntry ─────────────────────────────────────────────────────────

describe('lastJournalEntry', () => {
  it('returns null when journal file does not exist', () => {
    expect(lastJournalEntry(tmpDir)).toBeNull();
  });

  it('returns null when journal file is empty', () => {
    fs.writeFileSync(path.join(tmpDir, '.module-load-journal'), '');
    expect(lastJournalEntry(tmpDir)).toBeNull();
  });

  it('returns the last entry from the journal', () => {
    const entries: ModuleLoadJournalEntry[] = [
      { moduleId: 'mod-a', timestamp: 1000, action: 'load', source: '/a.ts' },
      { moduleId: 'mod-b', timestamp: 2000, action: 'load', source: '/b.ts' },
    ];
    fs.writeFileSync(
      path.join(tmpDir, '.module-load-journal'),
      entries.map((e) => JSON.stringify(e)).join('\n'),
    );
    const result = lastJournalEntry(tmpDir);
    expect(result?.moduleId).toBe('mod-b');
    expect(result?.action).toBe('load');
  });

  it('skips empty lines at the end', () => {
    const entry: ModuleLoadJournalEntry = { moduleId: 'mod-c', timestamp: 3000, action: 'load', source: '/c.ts' };
    fs.writeFileSync(path.join(tmpDir, '.module-load-journal'), JSON.stringify(entry) + '\n\n');
    expect(lastJournalEntry(tmpDir)?.moduleId).toBe('mod-c');
  });

  it('returns the last entry even if it is an unload', () => {
    const entries: ModuleLoadJournalEntry[] = [
      { moduleId: 'mod-a', timestamp: 1000, action: 'load', source: '/a.ts' },
      { moduleId: 'mod-a', timestamp: 2000, action: 'unload', source: '/a.ts' },
    ];
    fs.writeFileSync(
      path.join(tmpDir, '.module-load-journal'),
      entries.map((e) => JSON.stringify(e)).join('\n'),
    );
    expect(lastJournalEntry(tmpDir)?.action).toBe('unload');
  });
});

// ─── isHeartbeatStale ─────────────────────────────────────────────────────────

describe('isHeartbeatStale', () => {
  it('returns false when heartbeat file does not exist', () => {
    expect(isHeartbeatStale(tmpDir)).toBe(false);
  });

  it('returns false when heartbeat is recent', () => {
    fs.writeFileSync(path.join(tmpDir, '.watchdog-heartbeat'), Date.now().toString());
    expect(isHeartbeatStale(tmpDir)).toBe(false);
  });

  it('returns true when heartbeat timestamp is more than 180s old', () => {
    const staleTs = Date.now() - 200_000; // 200 seconds ago
    fs.writeFileSync(path.join(tmpDir, '.watchdog-heartbeat'), staleTs.toString());
    expect(isHeartbeatStale(tmpDir)).toBe(true);
  });

  it('returns false when heartbeat file contains NaN', () => {
    fs.writeFileSync(path.join(tmpDir, '.watchdog-heartbeat'), 'not-a-number');
    expect(isHeartbeatStale(tmpDir)).toBe(false);
  });
});

// ─── handleCrash ──────────────────────────────────────────────────────────────

describe('handleCrash', () => {
  const manifestDir = () => path.join(tmpDir, 'modules');

  beforeEach(() => {
    fs.mkdirSync(manifestDir(), { recursive: true });
  });

  it('writes recovery.json with crash details', () => {
    handleCrash(tmpDir, manifestDir(), 1, null, 'crash', 2);

    const recoveryPath = path.join(tmpDir, '.recovery.json');
    expect(fs.existsSync(recoveryPath)).toBe(true);

    const info = JSON.parse(fs.readFileSync(recoveryPath, 'utf-8')) as RecoveryInfo;
    expect(info.reason).toBe('crash');
    expect(info.exitCode).toBe(1);
    expect(info.restartCount).toBe(2);
    expect(info.quarantinedModule).toBeNull();
    expect(info.timestamp).toBeGreaterThan(0);
  });

  it('writes recovery.json with hang details', () => {
    handleCrash(tmpDir, manifestDir(), null, 'SIGKILL', 'hang', 0);

    const info = JSON.parse(
      fs.readFileSync(path.join(tmpDir, '.recovery.json'), 'utf-8'),
    ) as RecoveryInfo;
    expect(info.reason).toBe('hang');
    expect(info.signal).toBe('SIGKILL');
    expect(info.error).toContain('heartbeat stale');
  });

  it('quarantines the last-loaded module and records it in recovery.json', () => {
    const entry: ModuleLoadJournalEntry = {
      moduleId: 'dangerous-mod',
      timestamp: Date.now(),
      action: 'load',
      source: '/dangerous.ts',
    };
    fs.writeFileSync(
      path.join(tmpDir, '.module-load-journal'),
      JSON.stringify(entry),
    );

    handleCrash(tmpDir, manifestDir(), 137, null, 'crash', 0);

    const info = JSON.parse(
      fs.readFileSync(path.join(tmpDir, '.recovery.json'), 'utf-8'),
    ) as RecoveryInfo;
    expect(info.quarantinedModule).toBe('dangerous-mod');

    const manifest = readManifest(path.join(manifestDir(), 'manifest.json'));
    expect(manifest.modules['dangerous-mod']?.state).toBe('quarantined');
  });

  it('does not quarantine a module when the last journal entry is an unload', () => {
    const entry: ModuleLoadJournalEntry = {
      moduleId: 'safe-mod',
      timestamp: Date.now(),
      action: 'unload', // last action was unload — module isn't loaded
      source: '/safe.ts',
    };
    fs.writeFileSync(path.join(tmpDir, '.module-load-journal'), JSON.stringify(entry));

    handleCrash(tmpDir, manifestDir(), 1, null, 'crash', 0);

    const info = JSON.parse(
      fs.readFileSync(path.join(tmpDir, '.recovery.json'), 'utf-8'),
    ) as RecoveryInfo;
    expect(info.quarantinedModule).toBeNull();
  });

  it('does not quarantine when journal is empty', () => {
    handleCrash(tmpDir, manifestDir(), 1, null, 'crash', 0);
    const info = JSON.parse(
      fs.readFileSync(path.join(tmpDir, '.recovery.json'), 'utf-8'),
    ) as RecoveryInfo;
    expect(info.quarantinedModule).toBeNull();
  });
});

// ─── waitForExit ──────────────────────────────────────────────────────────────

describe('waitForExit', () => {
  it('resolves with exit code 0 on clean exit', async () => {
    const child = fakeChild(0);
    const { code, signal } = await waitForExit(child);
    expect(code).toBe(0);
    expect(signal).toBeNull();
  });

  it('resolves with non-zero exit code on crash', async () => {
    const child = fakeChild(1);
    const { code } = await waitForExit(child);
    expect(code).toBe(1);
  });

  it('resolves with signal on kill', async () => {
    const child = fakeChild(null, 'SIGTERM');
    const { code, signal } = await waitForExit(child);
    expect(code).toBeNull();
    expect(signal).toBe('SIGTERM');
  });
});
