/**
 * src/modules/__tests__/tools.test.ts
 *
 * Tests for module management tools: module_create, module_load, module_unload,
 * module_list, module_source.
 *
 * Strategy:
 * - Use real temp directories (no mocking of file I/O)
 * - Create real compiled modules where needed
 * - Test tool return values (status: success/error, data shape)
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import { EventBus } from '../../core/event-bus.js';
import { ToolRegistry } from '../../tools/registry.js';
import type { SessionManager } from '../../sessions/index.js';
import { ModuleLoader } from '../loader.js';
import { createModuleTools } from '../tools.js';
import { writeManifest } from '../../watchdog/manifest.js';

// ─── Setup ─────────────────────────────────────────────────────────────────────

let tmpDir: string;
let modulesDir: string;
let journalPath: string;
let manifestPath: string;
let loader: ModuleLoader;
let bus: EventBus;
let tools: ToolRegistry;

const stubSessions = {} as unknown as SessionManager;

beforeEach(() => {
  tmpDir = path.join(os.tmpdir(), `tools-test-${randomUUID()}`);
  modulesDir = path.join(tmpDir, 'modules');
  fs.mkdirSync(path.join(modulesDir, 'dist'), { recursive: true });
  fs.mkdirSync(path.join(modulesDir, 'src'), { recursive: true });
  journalPath = path.join(tmpDir, '.module-load-journal');
  manifestPath = path.join(modulesDir, 'manifest.json');

  bus = new EventBus();
  tools = new ToolRegistry();
  loader = new ModuleLoader(
    modulesDir,
    bus,
    tools,
    stubSessions,
    journalPath,
    manifestPath,
  );
});

afterEach(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

// ─── Helper ───────────────────────────────────────────────────────────────────

function getToolHandlers() {
  const toolDefs = createModuleTools(loader, modulesDir, manifestPath);
  const toolMap: Record<string, (typeof toolDefs)[number]['handler']> = {};
  for (const t of toolDefs) {
    toolMap[t.name] = t.handler;
  }
  return toolMap;
}

const dummyContext = {
  sessionKey: 'test',
  workspaceDir: '/tmp',
  bus: new EventBus(),
};

const MINIMAL_MODULE_SOURCE = `
import type { RuntimeModule, ModuleContext } from '../src/modules/types.js';

const mod: RuntimeModule = {
  id: 'test-create',
  description: 'Created by test',
  async init(_ctx: ModuleContext) {},
  async dispose() {},
};

export default mod;
`;

const MINIMAL_MODULE_SOURCE_PLAIN = `
export default {
  id: 'test-create',
  description: 'Created by test',
  async init() {},
  async dispose() {},
};
`;

// ─── module_create ────────────────────────────────────────────────────────────

describe('module_create', () => {
  it('writes source file and compiles it', async () => {
    const { module_create: createHandler } = getToolHandlers();

    const result = await createHandler!(
      { id: 'test-create', source: MINIMAL_MODULE_SOURCE_PLAIN },
      dummyContext,
    );

    expect(result.status).toBe('success');
    expect(result.data).toMatchObject({
      id: 'test-create',
      sourcePath: expect.stringContaining('test-create.ts'),
      compiled: expect.stringContaining('test-create.mjs'),
    });

    // Files actually exist
    const data = result.data as { sourcePath: string; compiled: string };
    expect(fs.existsSync(data.sourcePath)).toBe(true);
    expect(fs.existsSync(data.compiled)).toBe(true);
  });

  it('source file contains the written content', async () => {
    const { module_create: createHandler } = getToolHandlers();
    const source = MINIMAL_MODULE_SOURCE_PLAIN;

    const result = await createHandler!({ id: 'content-check', source }, dummyContext);
    expect(result.status).toBe('success');

    const data = result.data as { sourcePath: string };
    const written = fs.readFileSync(data.sourcePath, 'utf-8');
    expect(written).toBe(source);
  });

  it('returns error for invalid module id (not kebab-case)', async () => {
    const { module_create: createHandler } = getToolHandlers();

    const result = await createHandler!(
      { id: 'Invalid_ID', source: MINIMAL_MODULE_SOURCE_PLAIN },
      dummyContext,
    );

    expect(result.status).toBe('error');
    expect(result.error).toContain('kebab-case');
  });

  it('returns error for id with path traversal', async () => {
    const { module_create: createHandler } = getToolHandlers();

    const result = await createHandler!(
      { id: '../etc/passwd', source: 'export default {};' },
      dummyContext,
    );

    expect(result.status).toBe('error');
  });

  it('returns error for TypeScript syntax errors', async () => {
    const { module_create: createHandler } = getToolHandlers();

    const result = await createHandler!(
      { id: 'bad-syntax', source: 'this is not valid typescript at all )(!)(!@' },
      dummyContext,
    );

    expect(result.status).toBe('error');
    expect(result.error).toBeTruthy();
  });

  it('does NOT automatically load the module (separate step)', async () => {
    const { module_create: createHandler } = getToolHandlers();

    await createHandler!({ id: 'no-autoload', source: MINIMAL_MODULE_SOURCE_PLAIN }, dummyContext);

    // Loader list should still be empty
    expect(loader.list()).toHaveLength(0);
  });
});

// ─── module_load ──────────────────────────────────────────────────────────────

describe('module_load', () => {
  async function createCompiledModule(id: string): Promise<void> {
    const { module_create: createHandler } = getToolHandlers();
    const source = `export default { id: '${id}', async init() {}, async dispose() {} };`;
    await createHandler!({ id, source }, dummyContext);
  }

  it('loads a compiled module successfully', async () => {
    await createCompiledModule('loadable');
    const { module_load: loadHandler } = getToolHandlers();

    const result = await loadHandler!({ id: 'loadable' }, dummyContext);

    expect(result.status).toBe('success');
    expect(result.data).toMatchObject({ loaded: true, id: 'loadable' });
    expect(loader.list()).toHaveLength(1);
  });

  it('returns error when compiled module does not exist', async () => {
    const { module_load: loadHandler } = getToolHandlers();

    const result = await loadHandler!({ id: 'nonexistent' }, dummyContext);

    expect(result.status).toBe('error');
    expect(result.error).toContain('not found');
  });

  it('returns error when module is already loaded', async () => {
    await createCompiledModule('already-loaded');
    const { module_load: loadHandler } = getToolHandlers();

    await loadHandler!({ id: 'already-loaded' }, dummyContext);
    const result = await loadHandler!({ id: 'already-loaded' }, dummyContext);

    expect(result.status).toBe('error');
    expect(result.error).toContain('already loaded');
  });
});

// ─── module_unload ────────────────────────────────────────────────────────────

describe('module_unload', () => {
  async function loadModule(id: string): Promise<void> {
    const { module_create: createHandler, module_load: loadHandler } = getToolHandlers();
    const source = `export default { id: '${id}', async init() {}, async dispose() {} };`;
    await createHandler!({ id, source }, dummyContext);
    await loadHandler!({ id }, dummyContext);
  }

  it('unloads a loaded module successfully', async () => {
    await loadModule('to-unload');
    const { module_unload: unloadHandler } = getToolHandlers();

    const result = await unloadHandler!({ id: 'to-unload' }, dummyContext);

    expect(result.status).toBe('success');
    expect(result.data).toMatchObject({ unloaded: true, id: 'to-unload' });
    expect(loader.list()).toHaveLength(0);
  });

  it('returns error when module is not loaded', async () => {
    const { module_unload: unloadHandler } = getToolHandlers();

    const result = await unloadHandler!({ id: 'not-loaded' }, dummyContext);

    expect(result.status).toBe('error');
    expect(result.error).toContain('not loaded');
  });

  it('uses default reason when reason not provided', async () => {
    await loadModule('no-reason');
    const { module_unload: unloadHandler } = getToolHandlers();

    const result = await unloadHandler!({ id: 'no-reason' }, dummyContext);
    expect(result.status).toBe('success');
  });

  it('uses provided reason', async () => {
    await loadModule('with-reason');
    const { module_unload: unloadHandler } = getToolHandlers();

    const result = await unloadHandler!({ id: 'with-reason', reason: 'explicit reason' }, dummyContext);
    expect(result.status).toBe('success');
  });
});

// ─── module_list ─────────────────────────────────────────────────────────────

describe('module_list', () => {
  it('returns empty list when no modules exist', async () => {
    const { module_list: listHandler } = getToolHandlers();

    const result = await listHandler!({}, dummyContext);

    expect(result.status).toBe('success');
    const data = result.data as { modules: unknown[]; count: number };
    expect(data.modules).toEqual([]);
    expect(data.count).toBe(0);
  });

  it('shows loaded module with active state', async () => {
    const { module_create: createHandler, module_load: loadHandler, module_list: listHandler } = getToolHandlers();
    const source = `export default { id: 'listed-mod', description: 'A module', async init() {}, async dispose() {} };`;
    await createHandler!({ id: 'listed-mod', source }, dummyContext);
    await loadHandler!({ id: 'listed-mod' }, dummyContext);

    const result = await listHandler!({}, dummyContext);
    expect(result.status).toBe('success');

    const data = result.data as { modules: Array<{ id: string; state: string }> };
    const mod = data.modules.find((m) => m.id === 'listed-mod');
    expect(mod?.state).toBe('active');
  });

  it('shows quarantined module from manifest', async () => {
    // Write a quarantined module to the manifest
    writeManifest(manifestPath, {
      modules: {
        'quarantined-one': {
          id: 'quarantined-one',
          source: '/somewhere/q.mjs',
          state: 'quarantined',
          quarantineReason: 'crashed hard',
        },
      },
      lastUpdated: Date.now(),
    });

    const { module_list: listHandler } = getToolHandlers();
    const result = await listHandler!({}, dummyContext);
    expect(result.status).toBe('success');

    const data = result.data as { modules: Array<{ id: string; state: string; quarantineReason: string | null }> };
    const mod = data.modules.find((m) => m.id === 'quarantined-one');
    expect(mod?.state).toBe('quarantined');
    expect(mod?.quarantineReason).toBe('crashed hard');
  });

  it('shows modules of all states', async () => {
    writeManifest(manifestPath, {
      modules: {
        'active-m': { id: 'active-m', source: '/a.mjs', state: 'active' },
        'disabled-m': { id: 'disabled-m', source: '/d.mjs', state: 'disabled' },
        'quarantined-m': { id: 'quarantined-m', source: '/q.mjs', state: 'quarantined', quarantineReason: 'bad' },
      },
      lastUpdated: Date.now(),
    });

    const { module_list: listHandler } = getToolHandlers();
    const result = await listHandler!({}, dummyContext);
    const data = result.data as { modules: Array<{ state: string }> };
    const states = data.modules.map((m) => m.state).sort();
    expect(states).toContain('active');
    expect(states).toContain('disabled');
    expect(states).toContain('quarantined');
  });
});

// ─── module_source ────────────────────────────────────────────────────────────

describe('module_source', () => {
  it('returns source content for a created module', async () => {
    const { module_create: createHandler, module_source: sourceHandler } = getToolHandlers();
    const source = MINIMAL_MODULE_SOURCE_PLAIN;

    await createHandler!({ id: 'source-read', source }, dummyContext);

    const result = await sourceHandler!({ id: 'source-read' }, dummyContext);
    expect(result.status).toBe('success');

    const data = result.data as { source: string; path: string };
    expect(data.source).toBe(source);
    expect(data.path).toContain('source-read.ts');
  });

  it('returns error when source file does not exist', async () => {
    const { module_source: sourceHandler } = getToolHandlers();

    const result = await sourceHandler!({ id: 'does-not-exist' }, dummyContext);

    expect(result.status).toBe('error');
    expect(result.error).toContain('not found');
  });

  it('returned path is absolute', async () => {
    const { module_create: createHandler, module_source: sourceHandler } = getToolHandlers();
    await createHandler!({ id: 'abs-source', source: MINIMAL_MODULE_SOURCE_PLAIN }, dummyContext);

    const result = await sourceHandler!({ id: 'abs-source' }, dummyContext);
    const data = result.data as { path: string };
    expect(path.isAbsolute(data.path)).toBe(true);
  });
});
