#!/usr/bin/env node
/**
 * src/watchdog/watchdog.ts — Eta Watchdog
 *
 * Spawns and monitors the runtime. On crash/hang: quarantines the last-loaded
 * module, writes recovery.json, restarts. Deliberately dumb — no LLM deps.
 * The one piece that cannot be self-modified.
 *
 * CLI: node dist/watchdog/watchdog.js [--entry <path>] [--sessions-dir <path>]
 *        [--max-restarts 5] [--restart-window 600]
 *
 * --entry: path to the runtime entry script (e.g. ~/.eta/eta.js)
 * --sessions-dir: where sessions, heartbeat, and module journal live
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { spawn, type ChildProcess } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { quarantineModule } from './manifest.js';
import type { RecoveryInfo, ModuleLoadJournalEntry } from './types.js';

const HEARTBEAT_STALE_MS = 180_000; // 3 min — runtime writes heartbeat every 60s
const HEARTBEAT_CHECK_MS = 30_000;  // poll heartbeat every 30s

// ─── CLI ──────────────────────────────────────────────────────────────────────

export interface WatchdogOptions {
  /** Path to the runtime entry script (eta.js) */
  entryPath: string;
  /** Path to the sessions directory */
  sessionsDir: string;
  maxRestarts: number;
  windowMs: number;
}

export function parseArgs(argv: string[]): WatchdogOptions {
  const homeDir = process.env.HOME ?? '/home/you';
  let entryPath = path.join(homeDir, '.eta', 'eta.js');
  let sessionsDir = path.join(homeDir, '.eta', 'sessions');
  let maxRestarts = 5, windowMs = 600_000;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--entry' && argv[i + 1])              entryPath = path.resolve(argv[++i]!);
    else if (argv[i] === '--sessions-dir' && argv[i + 1])  sessionsDir = path.resolve(argv[++i]!);
    else if (argv[i] === '--max-restarts' && argv[i + 1])  maxRestarts = parseInt(argv[++i]!, 10);
    else if (argv[i] === '--restart-window' && argv[i + 1]) windowMs = parseInt(argv[++i]!, 10) * 1_000;
  }
  return { entryPath, sessionsDir, maxRestarts, windowMs };
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

/** Last entry from the module-load-journal JSONL file, or null if empty/absent. */
export function lastJournalEntry(sessionsDir: string): ModuleLoadJournalEntry | null {
  try {
    const lines = fs.readFileSync(path.join(sessionsDir, '.module-load-journal'), 'utf-8')
      .trim().split('\n');
    for (let i = lines.length - 1; i >= 0; i--) {
      const l = lines[i]?.trim();
      if (l) return JSON.parse(l) as ModuleLoadJournalEntry;
    }
  } catch { /* file absent or empty */ }
  return null;
}

/** True if the runtime's heartbeat timestamp is stale (>180s old). */
export function isHeartbeatStale(sessionsDir: string): boolean {
  try {
    const ts = parseInt(fs.readFileSync(
      path.join(sessionsDir, '.watchdog-heartbeat'), 'utf-8').trim(), 10);
    return !isNaN(ts) && Date.now() - ts > HEARTBEAT_STALE_MS;
  } catch { return false; } // file not yet written — not stale
}

/** Health snapshot written by the runtime every 5 minutes. */
export interface HealthSnapshot {
  timestamp: number;
  pid: number;
  uptimeMinutes: number;
  memory: {
    rssMB: number;
    heapUsedMB: number;
    heapTotalMB: number;
    externalMB: number;
    arrayBuffersMB: number;
  };
}

const RSS_LIMIT_MB = 2048; // Kill if RSS exceeds 2GB

/** Read the health snapshot file. Returns null if absent or unparseable. */
export function readHealthSnapshot(sessionsDir: string): HealthSnapshot | null {
  try {
    const raw = fs.readFileSync(path.join(sessionsDir, '.health.json'), 'utf-8');
    return JSON.parse(raw) as HealthSnapshot;
  } catch { return null; }
}

/** True if the runtime's RSS exceeds the safety limit. */
export function isMemoryExcessive(sessionsDir: string): boolean {
  const snapshot = readHealthSnapshot(sessionsDir);
  if (!snapshot) return false;
  // Only act on recent snapshots (< 10 min old) to avoid stale reads
  if (Date.now() - snapshot.timestamp > 600_000) return false;
  return snapshot.memory.rssMB > RSS_LIMIT_MB;
}

function fmtExit(code: number | null, signal: string | null): string {
  return `code=${code ?? 'null'} signal=${signal ?? 'none'}`;
}

/**
 * Quarantine the last-loaded module (if any) and write recovery.json.
 * Called on crash or hang before restarting.
 */
export function handleCrash(
  sessionsDir: string, manifestDir: string,
  code: number | null, signal: string | null,
  reason: 'crash' | 'hang' | 'oom', restartCount: number,
): void {
  const entry = lastJournalEntry(sessionsDir);
  let quarantined: string | null = null;
  if (entry?.action === 'load') {
    quarantined = entry.moduleId;
    try {
      quarantineModule(path.join(manifestDir, 'manifest.json'), entry.moduleId,
        `${reason}: ${fmtExit(code, signal)}`);
      console.error(`[watchdog] quarantined module '${entry.moduleId}' (${reason})`);
    } catch (err) { console.error('[watchdog] quarantine failed:', err); }
  }
  const info: RecoveryInfo = {
    timestamp: Date.now(), reason, exitCode: code, signal,
    quarantinedModule: quarantined,
    error: reason === 'hang'
      ? 'Process heartbeat stale >180s — killed as hung'
      : `Process exited with ${fmtExit(code, signal)}`,
    restartCount,
  };
  fs.writeFileSync(path.join(sessionsDir, '.recovery.json'), JSON.stringify(info, null, 2));
  console.error('[watchdog] recovery.json written');
}

export function waitForExit(child: ChildProcess): Promise<{ code: number | null; signal: string | null }> {
  return new Promise((resolve) => { child.on('exit', (c, s) => resolve({ code: c, signal: s ?? null })); });
}

// ─── Main Loop ────────────────────────────────────────────────────────────────

// ─── Pre-flight Checks ─────────────────────────────────────────────────────

/**
 * Verify the watchdog can operate before entering the main loop.
 * Checks: entry script exists + readable, sessions dir exists + writable,
 * modules dir creatable. Throws with a clear message on failure.
 */
export function preflight(opts: WatchdogOptions): void {
  const { entryPath, sessionsDir } = opts;

  // Entry script must exist and be readable
  try {
    fs.accessSync(entryPath, fs.constants.R_OK);
  } catch {
    throw new Error(
      `[watchdog] entry script not found or not readable: ${entryPath}\n` +
      `  Check --entry path and file permissions.`,
    );
  }

  // Sessions dir must exist (or be creatable) and be writable
  try {
    fs.mkdirSync(sessionsDir, { recursive: true });
  } catch (err) {
    throw new Error(
      `[watchdog] cannot create sessions directory: ${sessionsDir}\n` +
      `  ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  try {
    fs.accessSync(sessionsDir, fs.constants.R_OK | fs.constants.W_OK);
  } catch {
    throw new Error(
      `[watchdog] sessions directory not readable/writable: ${sessionsDir}\n` +
      `  Check directory permissions. Watchdog needs to read heartbeat/health\n` +
      `  files and write recovery.json, module journal, and restart sentinels.`,
    );
  }

  // Test that we can actually write a file in the sessions dir
  const testFile = path.join(sessionsDir, '.watchdog-preflight');
  try {
    fs.writeFileSync(testFile, 'ok');
    fs.unlinkSync(testFile);
  } catch (err) {
    throw new Error(
      `[watchdog] cannot write to sessions directory: ${sessionsDir}\n` +
      `  ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  // Modules dir
  const manifestDir = path.join(sessionsDir, 'modules');
  try {
    fs.mkdirSync(manifestDir, { recursive: true });
    fs.accessSync(manifestDir, fs.constants.R_OK | fs.constants.W_OK);
  } catch (err) {
    throw new Error(
      `[watchdog] cannot create/access modules directory: ${manifestDir}\n` +
      `  ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  console.log(`[watchdog] preflight OK`);
  console.log(`  entry:    ${entryPath}`);
  console.log(`  sessions: ${sessionsDir}`);
  console.log(`  modules:  ${manifestDir}`);
}

export async function run(opts: WatchdogOptions): Promise<void> {
  const { sessionsDir, entryPath } = opts;

  // Verify everything is accessible before entering the loop
  preflight(opts);

  const manifestDir = path.join(sessionsDir, 'modules');
  fs.mkdirSync(manifestDir, { recursive: true });

  let restarts = 0, windowStart = Date.now();
  let current: ChildProcess | null = null;
  let hangKilled = false;

  // Forward SIGINT/SIGTERM to child; force-kill if it doesn't exit within 10s
  for (const sig of ['SIGINT', 'SIGTERM'] as const) {
    process.on(sig, () => {
      console.log(`[watchdog] ${sig} — forwarding to child`);
      current?.kill(sig);
      setTimeout(() => { current?.kill('SIGKILL'); process.exit(0); }, 10_000).unref();
    });
  }

  while (true) {
    if (Date.now() - windowStart > opts.windowMs) { restarts = 0; windowStart = Date.now(); }
    if (restarts >= opts.maxRestarts) {
      console.error(`[watchdog] exceeded max restarts (${opts.maxRestarts}) in window — fatal`);
      process.exit(1);
    }

    hangKilled = false;
    console.log(`[watchdog] spawning runtime: ${entryPath} (attempt ${restarts + 1}/${opts.maxRestarts})`);

    // stdio: 'inherit' — child shares our file descriptors (stdout/stderr passthrough)
    // Use process.execPath (not bare 'node') so the child uses the same
    // Node binary as the watchdog — avoids systemd PATH resolving to a
    // system Node that doesn't support ESM imports.
    const child = spawn(process.execPath, [entryPath], { stdio: 'inherit' });
    current = child;
    console.log(`[watchdog] runtime pid=${child.pid}`);

    // Heartbeat monitor — kill child if it stops writing the heartbeat file
    // Also checks memory usage via .health.json — kills if RSS exceeds limit
    // Also checks for restart request sentinel file
    let oomKilled = false;
    let restartRequested = false;
    const restartSentinelPath = path.join(sessionsDir, '.restart-requested');
    const hbTimer = setInterval(() => {
      // Graceful restart request — runtime writes sentinel, watchdog sends SIGTERM
      if (fs.existsSync(restartSentinelPath)) {
        console.log('[watchdog] restart requested by runtime — sending SIGTERM');
        restartRequested = true;
        try { fs.unlinkSync(restartSentinelPath); } catch { /* non-fatal */ }
        child.kill('SIGTERM');
        // Give it 10s to shut down gracefully, then force-kill
        setTimeout(() => { child.kill('SIGKILL'); }, 10_000).unref();
        return;
      }
      if (isHeartbeatStale(sessionsDir)) {
        console.error('[watchdog] heartbeat stale — killing hung runtime');
        hangKilled = true;
        handleCrash(sessionsDir, manifestDir, null, 'SIGKILL', 'hang', restarts);
        child.kill('SIGKILL');
        return;
      }
      if (isMemoryExcessive(sessionsDir)) {
        const snapshot = readHealthSnapshot(sessionsDir);
        console.error(
          `[watchdog] RSS ${snapshot?.memory.rssMB ?? '?'}MB exceeds ${RSS_LIMIT_MB}MB limit — ` +
          `killing for OOM (heap=${snapshot?.memory.heapUsedMB ?? '?'}MB ` +
          `external=${snapshot?.memory.externalMB ?? '?'}MB ` +
          `arrayBuffers=${snapshot?.memory.arrayBuffersMB ?? '?'}MB)`,
        );
        oomKilled = true;
        handleCrash(sessionsDir, manifestDir, null, 'SIGKILL', 'oom', restarts);
        child.kill('SIGKILL');
      }
    }, HEARTBEAT_CHECK_MS);

    const { code, signal } = await waitForExit(child);
    clearInterval(hbTimer);
    current = null;

    if (code === 0 && !restartRequested) {
      console.log('[watchdog] runtime exited cleanly — shutting down');
      process.exit(0);
    }

    if (restartRequested) {
      // Requested restart — don't count against restart limit, don't write crash recovery
      console.log('[watchdog] runtime exited after requested restart — restarting immediately');
    } else if (!hangKilled && !oomKilled) {
      console.error(`[watchdog] runtime crashed (${fmtExit(code, signal)})`);
      handleCrash(sessionsDir, manifestDir, code, signal, 'crash', restarts);
      restarts++;
    } else {
      restarts++;
    }
    await new Promise((r) => setTimeout(r, 2_000)); // brief cooldown before restart
  }
}

// ─── Entry Point ──────────────────────────────────────────────────────────────

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  run(parseArgs(process.argv.slice(2))).catch((err: unknown) => {
    console.error('[watchdog] fatal error:', err);
    process.exit(1);
  });
}
