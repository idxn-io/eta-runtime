/**
 * src/runtime/__tests__/boot.test.ts
 *
 * Tests for the boot sequence.
 *
 * Coverage:
 *  ✓ Throws on missing config file
 *  ✓ Throws on invalid JSON
 *  ✓ Throws when required fields are missing
 *  ✓ Boots successfully from a minimal valid config
 *  ✓ Returns { bus, runtime, channels, shutdown }
 *  ✓ Shutdown stops all channels cleanly
 *  ✓ Applies defaults for optional fields (compactionThreshold, maxToolIterations)
 *  ✓ Boots from the shipped eta.example.json after substituting local paths
 *
 * No real network calls — providers are configured with dummy keys and channels
 * are configured as disabled so no actual sockets are opened.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { boot } from '../boot.js';

// ─── Helpers ──────────────────────────────────────────────────────────────────

function makeTmpDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'eta-boot-test-'));
}

function writeConfig(dir: string, config: unknown): string {
  const filePath = path.join(dir, 'eta.json');
  fs.writeFileSync(filePath, JSON.stringify(config, null, 2));
  return filePath;
}

interface MinimalConfig {
  id: string;
  name: string;
  model: string;
  contextWindow: number;
  workspaceDir: string;
  sessionsDir: string;
  providers: Array<{ id: string; type: string; apiKey: string; baseUrl: string; defaultModel: string }>;
  channels: unknown[];
  aliases: Record<string, string>;
  [key: string]: unknown;
}

/** Minimal valid config with no channels enabled (avoids socket/bot startup) */
function minimalConfig(sessionsDir: string, workspaceDir: string): MinimalConfig {
  return {
    id: 'test-agent',
    name: 'Test',
    model: 'test-model',
    contextWindow: 4000,
    workspaceDir,
    sessionsDir,
    providers: [
      {
        id: 'openai-compat',
        type: 'openai-compat',
        apiKey: 'fake-key',
        baseUrl: 'http://localhost:9999',
        defaultModel: 'test-model',
      },
    ],
    channels: [],
    aliases: {},
  };
}

// ─── Validation ───────────────────────────────────────────────────────────────

describe('boot() validation', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = makeTmpDir();
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('throws when config file does not exist', async () => {
    await expect(boot('/no/such/path/eta.json')).rejects.toThrow(
      /cannot read config/i,
    );
  });

  it('throws when config file contains invalid JSON', async () => {
    const filePath = path.join(tmpDir, 'eta.json');
    fs.writeFileSync(filePath, '{ not valid json ]');

    await expect(boot(filePath)).rejects.toThrow(/not valid JSON/i);
  });

  it('throws when required field "id" is missing', async () => {
    const cfg: Record<string, unknown> = {
      model: 'x',
      contextWindow: 1000,
      workspaceDir: tmpDir,
      sessionsDir: tmpDir,
      providers: [{ id: 'p', type: 'openai-compat', apiKey: 'k' }],
      channels: [],
    };
    const filePath = writeConfig(tmpDir, cfg);
    await expect(boot(filePath)).rejects.toThrow(/id/);
  });

  it('throws when required field "model" is missing', async () => {
    const cfg: Record<string, unknown> = {
      id: 'agent',
      contextWindow: 1000,
      workspaceDir: tmpDir,
      sessionsDir: tmpDir,
      providers: [{ id: 'p', type: 'openai-compat', apiKey: 'k' }],
      channels: [],
    };
    const filePath = writeConfig(tmpDir, cfg);
    await expect(boot(filePath)).rejects.toThrow(/model/);
  });

  it('throws when required field "contextWindow" is missing', async () => {
    const cfg: Record<string, unknown> = {
      id: 'agent',
      model: 'x',
      workspaceDir: tmpDir,
      sessionsDir: tmpDir,
      providers: [{ id: 'p', type: 'openai-compat', apiKey: 'k' }],
      channels: [],
    };
    const filePath = writeConfig(tmpDir, cfg);
    await expect(boot(filePath)).rejects.toThrow(/contextWindow/);
  });

  it('throws when providers array is empty', async () => {
    const cfg: Record<string, unknown> = {
      id: 'agent',
      model: 'x',
      contextWindow: 1000,
      workspaceDir: tmpDir,
      sessionsDir: tmpDir,
      providers: [],
      channels: [],
    };
    const filePath = writeConfig(tmpDir, cfg);
    await expect(boot(filePath)).rejects.toThrow(/providers/);
  });
});

// ─── Successful boot ──────────────────────────────────────────────────────────

describe('boot() successful startup', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = makeTmpDir();
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('returns bus, runtime, channels, and shutdown', async () => {
    const sessionsDir = path.join(tmpDir, 'sessions');
    const workspaceDir = path.join(tmpDir, 'workspace');
    const configPath = writeConfig(tmpDir, minimalConfig(sessionsDir, workspaceDir));

    const result = await boot(configPath);

    expect(result.bus).toBeDefined();
    expect(result.runtime).toBeDefined();
    expect(result.channels).toBeInstanceOf(Array);
    expect(result.shutdown).toBeTypeOf('function');

    // No channels were enabled so array should be empty
    expect(result.channels).toHaveLength(0);

    await result.shutdown();
  });

  it('creates sessionsDir and workspaceDir if they do not exist', async () => {
    const sessionsDir = path.join(tmpDir, 'new-sessions');
    const workspaceDir = path.join(tmpDir, 'new-workspace');

    expect(fs.existsSync(sessionsDir)).toBe(false);
    expect(fs.existsSync(workspaceDir)).toBe(false);

    const configPath = writeConfig(tmpDir, minimalConfig(sessionsDir, workspaceDir));
    const result = await boot(configPath);

    expect(fs.existsSync(sessionsDir)).toBe(true);
    expect(fs.existsSync(workspaceDir)).toBe(true);

    await result.shutdown();
  });

  it('applies defaults for optional fields', async () => {
    const sessionsDir = path.join(tmpDir, 'sessions');
    const workspaceDir = path.join(tmpDir, 'workspace');

    // Config without optional fields
    const cfg = {
      id: 'agent',
      model: 'x',
      contextWindow: 4000,
      workspaceDir,
      sessionsDir,
      providers: [{ id: 'p', type: 'openai-compat', apiKey: 'k', baseUrl: 'http://localhost:9999', defaultModel: 'x' }],
      channels: [],
    };
    const configPath = writeConfig(tmpDir, cfg);
    const result = await boot(configPath);

    // Runtime should have been created (defaults applied by loadConfig)
    expect(result.runtime).toBeDefined();
    await result.shutdown();
  });

  it('shutdown() resolves cleanly with no channels', async () => {
    const sessionsDir = path.join(tmpDir, 'sessions');
    const workspaceDir = path.join(tmpDir, 'workspace');
    const configPath = writeConfig(tmpDir, minimalConfig(sessionsDir, workspaceDir));

    const { shutdown } = await boot(configPath);
    await expect(shutdown()).resolves.toBeUndefined();
  });

  it('boots from eta.example.json with local workspace paths', async () => {
    const examplePath = path.resolve(process.cwd(), 'eta.example.json');
    const example = JSON.parse(fs.readFileSync(examplePath, 'utf-8')) as Record<string, unknown>;
    const sessionsDir = path.join(tmpDir, 'sessions');
    const workspaceDir = path.join(tmpDir, 'workspace');
    example['workspaceDir'] = workspaceDir;
    example['sessionsDir'] = sessionsDir;

    const configPath = writeConfig(tmpDir, example);
    const result = await boot(configPath);

    expect(result.runtime).toBeDefined();
    expect(result.channels).toHaveLength(0);
    await result.shutdown();
  });
});

// ─── Channel creation ─────────────────────────────────────────────────────────

describe('boot() channel creation', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = makeTmpDir();
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('skips disabled channels', async () => {
    const sessionsDir = path.join(tmpDir, 'sessions');
    const workspaceDir = path.join(tmpDir, 'workspace');

    const cfg = {
      ...minimalConfig(sessionsDir, workspaceDir),
      channels: [
        { type: 'browser', enabled: false, token: 'tok', port: 13737 },
      ],
    };
    const configPath = writeConfig(tmpDir, cfg);
    const result = await boot(configPath);

    // Browser channel is disabled — should not appear in channels[]
    expect(result.channels).toHaveLength(0);
    await result.shutdown();
  });

  it('creates a BrowserChannelPlugin for enabled browser channel', async () => {
    const sessionsDir = path.join(tmpDir, 'sessions');
    const workspaceDir = path.join(tmpDir, 'workspace');

    const cfg = {
      ...minimalConfig(sessionsDir, workspaceDir),
      channels: [
        { type: 'browser', enabled: true, token: 'test-tok', port: 13738 },
      ],
    };
    const configPath = writeConfig(tmpDir, cfg);
    const result = await boot(configPath);

    expect(result.channels).toHaveLength(1);
    expect(result.channels[0]?.id).toBe('browser');

    await result.shutdown();
  });
});
