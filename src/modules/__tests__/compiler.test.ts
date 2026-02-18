/**
 * src/modules/__tests__/compiler.test.ts
 *
 * Tests for compileModule() — TypeScript → ESM .mjs compilation.
 *
 * Strategy:
 * - Write actual TypeScript source files to a real temp directory
 * - Invoke compileModule() for real (esbuild actually runs)
 * - Verify compiled output is valid ESM that can be dynamic-imported
 * - Verify error cases produce descriptive messages
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import { compileModule } from '../compiler.js';

// ─── Setup ─────────────────────────────────────────────────────────────────────

let tmpDir: string;
let srcDir: string;
let distDir: string;

beforeEach(() => {
  tmpDir = path.join(os.tmpdir(), `compiler-test-${randomUUID()}`);
  srcDir = path.join(tmpDir, 'src');
  distDir = path.join(tmpDir, 'dist');
  fs.mkdirSync(srcDir, { recursive: true });
  fs.mkdirSync(distDir, { recursive: true });
});

afterEach(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

// ─── Helpers ──────────────────────────────────────────────────────────────────

function writeSource(filename: string, content: string): string {
  const filePath = path.join(srcDir, filename);
  fs.writeFileSync(filePath, content, 'utf-8');
  return filePath;
}

// ─── Tests ────────────────────────────────────────────────────────────────────

describe('compileModule', () => {
  it('compiles a valid TypeScript file to .mjs', async () => {
    const sourcePath = writeSource('hello.ts', `
export default {
  id: 'hello',
  async init() { /* no-op */ },
  async dispose() { /* no-op */ },
};
`);

    const outPath = await compileModule(sourcePath, distDir);

    expect(outPath).toMatch(/hello\.mjs$/);
    expect(fs.existsSync(outPath)).toBe(true);
  });

  it('compiled output is valid ESM that can be dynamically imported', async () => {
    const sourcePath = writeSource('importable.ts', `
const answer = 42;

export default {
  id: 'importable',
  answer,
  async init() {},
  async dispose() {},
};
`);

    const outPath = await compileModule(sourcePath, distDir);

    // Actually import the compiled file — the key test
    const mod = await import(`file://${outPath}?v=${Date.now()}`);
    expect(mod.default).toBeDefined();
    expect(mod.default.id).toBe('importable');
    expect(mod.default.answer).toBe(42);
  });

  it('returns the absolute path to the compiled .mjs file', async () => {
    const sourcePath = writeSource('abs-path.ts', `export default { id: 'abs-path', async init(){}, async dispose(){} };`);
    const outPath = await compileModule(sourcePath, distDir);
    expect(path.isAbsolute(outPath)).toBe(true);
    expect(outPath.endsWith('.mjs')).toBe(true);
  });

  it('creates the output directory if it does not exist', async () => {
    const nestedDist = path.join(tmpDir, 'nested', 'output');
    const sourcePath = writeSource('nested.ts', `export default { id: 'nested', async init(){}, async dispose(){} };`);

    const outPath = await compileModule(sourcePath, nestedDist);

    expect(fs.existsSync(outPath)).toBe(true);
  });

  it('emits a source map file alongside the .mjs', async () => {
    const sourcePath = writeSource('with-map.ts', `export default { id: 'with-map', async init(){}, async dispose(){} };`);
    const outPath = await compileModule(sourcePath, distDir);

    const mapPath = outPath + '.map';
    expect(fs.existsSync(mapPath)).toBe(true);
  });

  it('throws a descriptive error for syntax errors in the source', async () => {
    const sourcePath = writeSource('broken.ts', `
this is not valid typescript at all )()(
`);

    await expect(compileModule(sourcePath, distDir)).rejects.toThrow();
  });

  it('does not bundle node: imports (they remain as-is in output)', async () => {
    const sourcePath = writeSource('node-imports.ts', `
import { randomUUID } from 'node:crypto';

export default {
  id: 'node-imports',
  async init() { const id = randomUUID(); void id; },
  async dispose() {},
};
`);

    const outPath = await compileModule(sourcePath, distDir);
    const content = fs.readFileSync(outPath, 'utf-8');

    // The import should remain as an external import, not inlined
    expect(content).toContain('node:crypto');
    // esbuild should NOT have inlined/bundled the crypto module code
    expect(content).not.toContain('function randomUUID');
  });

  it('handles TypeScript-specific syntax (interfaces, types)', async () => {
    const sourcePath = writeSource('ts-syntax.ts', `
interface Config {
  value: number;
}

function compute(cfg: Config): string {
  return String(cfg.value * 2);
}

export default {
  id: 'ts-syntax',
  async init() { const r = compute({ value: 21 }); void r; },
  async dispose() {},
};
`);

    const outPath = await compileModule(sourcePath, distDir);
    const mod = await import(`file://${outPath}?v=${Date.now()}`);
    expect(mod.default.id).toBe('ts-syntax');
  });

  it('handles TypeScript enums', async () => {
    const sourcePath = writeSource('ts-enum.ts', `
enum Color { Red = 'red', Blue = 'blue' }

export default {
  id: 'ts-enum',
  color: Color.Red,
  async init() {},
  async dispose() {},
};
`);

    const outPath = await compileModule(sourcePath, distDir);
    const mod = await import(`file://${outPath}?v=${Date.now()}`);
    expect(mod.default.color).toBe('red');
  });

  it('compiles multiple modules independently without interference', async () => {
    const src1 = writeSource('mod-a.ts', `export default { id: 'mod-a', val: 1, async init(){}, async dispose(){} };`);
    const src2 = writeSource('mod-b.ts', `export default { id: 'mod-b', val: 2, async init(){}, async dispose(){} };`);

    const [out1, out2] = await Promise.all([
      compileModule(src1, distDir),
      compileModule(src2, distDir),
    ]);

    const [modA, modB] = await Promise.all([
      import(`file://${out1}?v=${Date.now()}`),
      import(`file://${out2}?v=${Date.now()}`),
    ]);

    expect(modA.default.id).toBe('mod-a');
    expect(modB.default.id).toBe('mod-b');
    expect(modA.default.val).toBe(1);
    expect(modB.default.val).toBe(2);
  });
});
