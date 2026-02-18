/**
 * src/watchdog/types.ts
 *
 * Shared types between the watchdog and the µOrchestrator runtime.
 * This file is the only coupling point between the two processes.
 *
 * Design:
 * - All interfaces are plain data (JSON-serialisable)
 * - The watchdog writes RecoveryInfo and ModuleManifest; the runtime reads them
 * - The runtime writes ModuleLoadJournalEntry and the heartbeat file; the watchdog reads them
 */

// ─── Module Load Journal ──────────────────────────────────────────────────────

/** Written by the runtime to <sessionsDir>/.module-load-journal (one JSON line per entry) */
export interface ModuleLoadJournalEntry {
  moduleId: string;
  timestamp: number;
  action: 'load' | 'unload';
  /** Absolute path to the module source file */
  source: string;
}

// ─── Recovery Info ────────────────────────────────────────────────────────────

/** Written by the watchdog to <sessionsDir>/.recovery.json; read by the runtime on next boot */
export interface RecoveryInfo {
  timestamp: number;
  reason: 'crash' | 'hang' | 'oom';
  exitCode: number | null;
  signal: string | null;
  /** moduleId of the quarantined module, or null if no module was implicated */
  quarantinedModule: string | null;
  error: string;
  restartCount: number;
}

// ─── Module Manifest ──────────────────────────────────────────────────────────

/**
 * Module manifest — persisted to <sessionsDir>/modules/manifest.json.
 * Tracks the state of each dynamically-loaded module across restarts.
 */
export interface ModuleManifest {
  modules: Record<string, ModuleManifestEntry>;
  lastUpdated: number;
}

export interface ModuleManifestEntry {
  id: string;
  /** Absolute path to the module source file */
  source: string;
  state: 'active' | 'quarantined' | 'disabled';
  /** Why the module was quarantined */
  quarantineReason?: string;
  /** Unix ms when the module was quarantined */
  quarantinedAt?: number;
  /** Unix ms when the module was last loaded */
  loadedAt?: number;
}
