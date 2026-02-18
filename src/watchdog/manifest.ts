/**
 * src/watchdog/manifest.ts
 *
 * Module manifest read/write utilities.
 *
 * The manifest tracks which modules are active, quarantined, or disabled.
 * It lives at <sessionsDir>/modules/manifest.json and survives process crashes.
 *
 * Design:
 * - All operations are synchronous — no async complexity in the supervisor path
 * - Writes use an atomic temp-file + rename pattern to survive mid-write crashes
 * - Missing manifest file returns an empty manifest (not an error)
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import type { ModuleManifest, ModuleManifestEntry } from './types.js';

// ─── Read ─────────────────────────────────────────────────────────────────────

/**
 * Read the manifest from disk.
 * Returns an empty manifest if the file does not exist or cannot be parsed.
 */
export function readManifest(manifestPath: string): ModuleManifest {
  try {
    const raw = fs.readFileSync(manifestPath, 'utf-8');
    return JSON.parse(raw) as ModuleManifest;
  } catch {
    return { modules: {}, lastUpdated: 0 };
  }
}

// ─── Write ────────────────────────────────────────────────────────────────────

/**
 * Write the manifest to disk atomically.
 * Writes to a temp file first, then renames to the target path.
 * A crash during write leaves either the old file intact or the new file in place.
 */
export function writeManifest(manifestPath: string, manifest: ModuleManifest): void {
  const updated: ModuleManifest = { ...manifest, lastUpdated: Date.now() };
  const tmp = `${manifestPath}.tmp${process.pid}`;

  try {
    fs.mkdirSync(path.dirname(manifestPath), { recursive: true });
    fs.writeFileSync(tmp, JSON.stringify(updated, null, 2));
    fs.renameSync(tmp, manifestPath);
  } catch (err) {
    // Clean up temp file on failure
    try { fs.unlinkSync(tmp); } catch {}
    throw err;
  }
}

// ─── Quarantine ───────────────────────────────────────────────────────────────

/**
 * Mark a module as quarantined in the manifest.
 * If the module isn't yet in the manifest, creates a minimal entry.
 * Writes the updated manifest atomically.
 */
export function quarantineModule(
  manifestPath: string,
  moduleId: string,
  reason: string,
): void {
  const manifest = readManifest(manifestPath);
  const existing = manifest.modules[moduleId];

  manifest.modules[moduleId] = {
    id: moduleId,
    source: existing?.source ?? '',
    state: 'quarantined',
    quarantineReason: reason,
    quarantinedAt: Date.now(),
    loadedAt: existing?.loadedAt,
  };

  writeManifest(manifestPath, manifest);
}

// ─── Query ────────────────────────────────────────────────────────────────────

/**
 * Return only the active (non-quarantined, non-disabled) entries.
 */
export function getActiveModules(manifest: ModuleManifest): ModuleManifestEntry[] {
  return Object.values(manifest.modules).filter((m) => m.state === 'active');
}
