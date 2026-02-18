/**
 * src/watchdog/__tests__/manifest.test.ts
 *
 * Tests for the module manifest CRUD operations.
 *
 * Strategy:
 * - Use a real temp directory for every test (tmpdir + randomUUID)
 * - No mocking — manifest operations are pure file I/O, test them for real
 * - After each test, clean up the temp directory
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import {
  readManifest,
  writeManifest,
  quarantineModule,
  getActiveModules,
} from '../manifest.js';
import type { ModuleManifest, ModuleManifestEntry } from '../types.js';

// ─── Setup ─────────────────────────────────────────────────────────────────────

let tmpDir: string;
let manifestPath: string;

beforeEach(() => {
  tmpDir = path.join(os.tmpdir(), `watchdog-manifest-test-${randomUUID()}`);
  fs.mkdirSync(tmpDir, { recursive: true });
  manifestPath = path.join(tmpDir, 'manifest.json');
});

afterEach(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

// ─── readManifest ──────────────────────────────────────────────────────────────

describe('readManifest', () => {
  it('returns empty manifest when file does not exist', () => {
    const result = readManifest(manifestPath);
    expect(result.modules).toEqual({});
  });

  it('returns empty manifest when file contains invalid JSON', () => {
    fs.writeFileSync(manifestPath, 'not valid json');
    const result = readManifest(manifestPath);
    expect(result.modules).toEqual({});
  });

  it('reads a valid manifest from disk', () => {
    const manifest: ModuleManifest = {
      modules: {
        'test-mod': {
          id: 'test-mod',
          source: '/path/to/module.ts',
          state: 'active',
          loadedAt: 1000,
        },
      },
      lastUpdated: 1000,
    };
    fs.writeFileSync(manifestPath, JSON.stringify(manifest));
    const result = readManifest(manifestPath);
    expect(result.modules['test-mod']).toMatchObject({ id: 'test-mod', state: 'active' });
  });
});

// ─── writeManifest ────────────────────────────────────────────────────────────

describe('writeManifest', () => {
  it('writes a manifest to disk and round-trips correctly', () => {
    const manifest: ModuleManifest = {
      modules: {
        'my-module': { id: 'my-module', source: '/src/my-module.ts', state: 'active' },
      },
      lastUpdated: 0,
    };
    writeManifest(manifestPath, manifest);

    const result = readManifest(manifestPath);
    expect(result.modules['my-module']).toMatchObject({ id: 'my-module', state: 'active' });
    // writeManifest updates lastUpdated
    expect(result.lastUpdated).toBeGreaterThan(0);
  });

  it('creates parent directories if they do not exist', () => {
    const deepPath = path.join(tmpDir, 'a', 'b', 'c', 'manifest.json');
    writeManifest(deepPath, { modules: {}, lastUpdated: 0 });
    expect(fs.existsSync(deepPath)).toBe(true);
  });

  it('does not leave a .tmp file on success (atomic write)', () => {
    writeManifest(manifestPath, { modules: {}, lastUpdated: 0 });
    const files = fs.readdirSync(tmpDir);
    expect(files.filter((f) => f.includes('.tmp'))).toHaveLength(0);
    expect(files).toContain('manifest.json');
  });

  it('overwrites an existing manifest without corruption', () => {
    const v1: ModuleManifest = {
      modules: { 'mod-a': { id: 'mod-a', source: '/a.ts', state: 'active' } },
      lastUpdated: 0,
    };
    writeManifest(manifestPath, v1);

    const v2: ModuleManifest = {
      modules: {
        'mod-a': { id: 'mod-a', source: '/a.ts', state: 'disabled' },
        'mod-b': { id: 'mod-b', source: '/b.ts', state: 'active' },
      },
      lastUpdated: 0,
    };
    writeManifest(manifestPath, v2);

    const result = readManifest(manifestPath);
    expect(result.modules['mod-a']?.state).toBe('disabled');
    expect(result.modules['mod-b']?.state).toBe('active');
    expect(Object.keys(result.modules)).toHaveLength(2);
  });
});

// ─── quarantineModule ─────────────────────────────────────────────────────────

describe('quarantineModule', () => {
  it('creates a quarantined entry for a module not yet in the manifest', () => {
    quarantineModule(manifestPath, 'bad-module', 'crash: code=1 signal=none');

    const result = readManifest(manifestPath);
    const entry = result.modules['bad-module'];
    expect(entry).toBeDefined();
    expect(entry!.state).toBe('quarantined');
    expect(entry!.quarantineReason).toBe('crash: code=1 signal=none');
    expect(entry!.quarantinedAt).toBeGreaterThan(0);
  });

  it('preserves existing fields when quarantining a known module', () => {
    const manifest: ModuleManifest = {
      modules: {
        'known-module': {
          id: 'known-module',
          source: '/src/known.ts',
          state: 'active',
          loadedAt: 12345,
        },
      },
      lastUpdated: 0,
    };
    writeManifest(manifestPath, manifest);

    quarantineModule(manifestPath, 'known-module', 'hang: code=null signal=SIGKILL');

    const result = readManifest(manifestPath);
    const entry = result.modules['known-module']!;
    expect(entry.state).toBe('quarantined');
    expect(entry.source).toBe('/src/known.ts');
    expect(entry.loadedAt).toBe(12345);
    expect(entry.quarantineReason).toBe('hang: code=null signal=SIGKILL');
  });

  it('updates quarantine reason if module is quarantined again', () => {
    quarantineModule(manifestPath, 'flaky', 'crash: code=1 signal=none');
    quarantineModule(manifestPath, 'flaky', 'crash: code=139 signal=none');

    const entry = readManifest(manifestPath).modules['flaky']!;
    expect(entry.quarantineReason).toBe('crash: code=139 signal=none');
  });
});

// ─── getActiveModules ─────────────────────────────────────────────────────────

describe('getActiveModules', () => {
  function makeEntry(
    id: string,
    state: ModuleManifestEntry['state'],
  ): ModuleManifestEntry {
    return { id, source: `/${id}.ts`, state };
  }

  it('returns empty array for empty manifest', () => {
    expect(getActiveModules({ modules: {}, lastUpdated: 0 })).toEqual([]);
  });

  it('returns only active modules', () => {
    const manifest: ModuleManifest = {
      modules: {
        active1: makeEntry('active1', 'active'),
        active2: makeEntry('active2', 'active'),
        quarantined: makeEntry('quarantined', 'quarantined'),
        disabled: makeEntry('disabled', 'disabled'),
      },
      lastUpdated: 0,
    };
    const active = getActiveModules(manifest);
    expect(active).toHaveLength(2);
    expect(active.map((m) => m.id).sort()).toEqual(['active1', 'active2']);
  });

  it('returns empty array when all modules are quarantined or disabled', () => {
    const manifest: ModuleManifest = {
      modules: {
        a: makeEntry('a', 'quarantined'),
        b: makeEntry('b', 'disabled'),
      },
      lastUpdated: 0,
    };
    expect(getActiveModules(manifest)).toHaveLength(0);
  });
});
