import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdirSync, writeFileSync, existsSync, rmSync, readFileSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import {
  findLockfile,
  readLockFile,
  writeLockFile,
  reapExpired,
  pathOverlaps,
  checkLock,
  acquireClaim,
  releaseClaim,
  lockStatus,
  withLockCheck,
  withExecAdvisory,
} from '../lockfile.js';
import type { ToolDefinition, ToolResult } from '../types.js';

// ─── Test Helpers ─────────────────────────────────────────────────────────────

let testDir: string;

function makeTempDir(): string {
  const dir = join(tmpdir(), `eta-lockfile-test-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  mkdirSync(dir, { recursive: true });
  return dir;
}

beforeEach(() => {
  testDir = makeTempDir();
});

afterEach(() => {
  try {
    rmSync(testDir, { recursive: true, force: true });
  } catch { /* best effort */ }
});

const mockContext = (sessionKey = 'main:telegram:123') => ({
  sessionKey,
  workspaceDir: '/tmp/ws',
  bus: { subscribe: () => {}, emit: async () => {} } as any,
});

// ─── findLockfile ─────────────────────────────────────────────────────────────

describe('findLockfile', () => {
  it('returns null when no lockfile exists', () => {
    expect(findLockfile(testDir)).toBeNull();
  });

  it('finds lockfile in same directory', () => {
    writeFileSync(join(testDir, '.agent-lock'), '{"claims":[]}');
    const result = findLockfile(testDir);
    expect(result).not.toBeNull();
    expect(result!.lockDir).toBe(testDir);
  });

  it('finds lockfile in parent directory (sled)', () => {
    writeFileSync(join(testDir, '.agent-lock'), '{"claims":[]}');
    const child = join(testDir, 'src', 'runtime');
    mkdirSync(child, { recursive: true });
    const result = findLockfile(child);
    expect(result).not.toBeNull();
    expect(result!.lockDir).toBe(testDir);
  });

  it('finds lockfile from file path', () => {
    writeFileSync(join(testDir, '.agent-lock'), '{"claims":[]}');
    const result = findLockfile(join(testDir, 'src', 'boot.ts'));
    expect(result).not.toBeNull();
    expect(result!.lockDir).toBe(testDir);
  });
});

// ─── pathOverlaps ─────────────────────────────────────────────────────────────

describe('pathOverlaps', () => {
  it('exact file match', () => {
    expect(pathOverlaps('src/boot.ts', ['src/boot.ts'])).toBe(true);
  });

  it('file under claimed directory', () => {
    expect(pathOverlaps('src/runtime/boot.ts', ['src/runtime/'])).toBe(true);
  });

  it('no overlap — different directories', () => {
    expect(pathOverlaps('src/tools/lock.ts', ['src/runtime/'])).toBe(false);
  });

  it('no overlap — different files', () => {
    expect(pathOverlaps('src/tools/lock.ts', ['src/tools/exec.ts'])).toBe(false);
  });

  it('directory claim covers nested files', () => {
    expect(pathOverlaps('src/channels/telegram/plugin.ts', ['src/channels/'])).toBe(true);
  });

  it('file claim does not cover sibling files', () => {
    expect(pathOverlaps('src/runtime/agent.ts', ['src/runtime/boot.ts'])).toBe(false);
  });

  it('target directory overlaps with claimed file inside it', () => {
    expect(pathOverlaps('src/runtime/', ['src/runtime/boot.ts'])).toBe(true);
  });
});

// ─── acquireClaim + checkLock ─────────────────────────────────────────────────

describe('acquireClaim', () => {
  it('creates lockfile and adds claim', () => {
    const result = acquireClaim(testDir, {
      agent: 'spiral',
      session: 'main:telegram:123',
      intent: 'testing',
      paths: ['src/runtime/'],
    });

    expect(result.success).toBe(true);
    expect(existsSync(result.lockfilePath)).toBe(true);

    const lockfile = readLockFile(result.lockfilePath);
    expect(lockfile.claims).toHaveLength(1);
    expect(lockfile.claims[0].agent).toBe('spiral');
  });

  it('allows non-overlapping claims from different agents', () => {
    acquireClaim(testDir, {
      agent: 'spiral',
      session: 'main:telegram:123',
      intent: 'working on runtime',
      paths: ['src/runtime/'],
    });

    const result = acquireClaim(testDir, {
      agent: 'helix',
      session: 'main:telegram:456',
      intent: 'working on tools',
      paths: ['src/tools/'],
    });

    expect(result.success).toBe(true);
    expect(result.conflicts).toHaveLength(0);

    const lockfile = readLockFile(result.lockfilePath);
    expect(lockfile.claims).toHaveLength(2);
  });

  it('blocks overlapping claims from different agents', () => {
    acquireClaim(testDir, {
      agent: 'spiral',
      session: 'main:telegram:123',
      intent: 'working on runtime',
      paths: ['src/runtime/'],
    });

    const result = acquireClaim(testDir, {
      agent: 'helix',
      session: 'main:telegram:456',
      intent: 'also touching runtime',
      paths: ['src/runtime/boot.ts'],
    });

    expect(result.success).toBe(false);
    expect(result.conflicts).toHaveLength(1);
    expect(result.conflicts[0].agent).toBe('spiral');
  });

  it('allows same agent+session to update their claim', () => {
    acquireClaim(testDir, {
      agent: 'spiral',
      session: 'main:telegram:123',
      intent: 'first pass',
      paths: ['src/runtime/'],
    });

    const result = acquireClaim(testDir, {
      agent: 'spiral',
      session: 'main:telegram:123',
      intent: 'expanded scope',
      paths: ['src/runtime/', 'src/tools/'],
    });

    expect(result.success).toBe(true);
    const lockfile = readLockFile(result.lockfilePath);
    expect(lockfile.claims).toHaveLength(1);
    expect(lockfile.claims[0].intent).toBe('expanded scope');
  });

  it('force=true overrides conflicts', () => {
    acquireClaim(testDir, {
      agent: 'spiral',
      session: 'main:telegram:123',
      intent: 'working on runtime',
      paths: ['src/runtime/'],
    });

    const result = acquireClaim(testDir, {
      agent: 'helix',
      session: 'main:telegram:456',
      intent: 'forcing',
      paths: ['src/runtime/boot.ts'],
    }, true);

    expect(result.success).toBe(true);
    expect(result.conflicts).toHaveLength(1);
  });
});

// ─── reapExpired ──────────────────────────────────────────────────────────────

describe('reapExpired', () => {
  it('removes expired claims', () => {
    const past = new Date(Date.now() - 60000).toISOString();
    const future = new Date(Date.now() + 60000).toISOString();

    const lockfile = {
      claims: [
        { agent: 'a', session: 's1', since: past, intent: 'old', paths: ['x'], expiresAt: past },
        { agent: 'b', session: 's2', since: past, intent: 'new', paths: ['y'], expiresAt: future },
      ],
    };

    const cleaned = reapExpired(lockfile);
    expect(cleaned.claims).toHaveLength(1);
    expect(cleaned.claims[0].agent).toBe('b');
  });
});

// ─── releaseClaim ─────────────────────────────────────────────────────────────

describe('releaseClaim', () => {
  it('removes claim and lockfile when empty', () => {
    const { lockfilePath } = acquireClaim(testDir, {
      agent: 'spiral',
      session: 'main:telegram:123',
      intent: 'testing',
      paths: ['src/'],
    });

    const result = releaseClaim(testDir, 'spiral', 'main:telegram:123');
    expect(result.released).toBe(true);
    expect(existsSync(lockfilePath)).toBe(false);
  });

  it('keeps lockfile when other claims remain', () => {
    acquireClaim(testDir, {
      agent: 'spiral',
      session: 'main:telegram:123',
      intent: 'my work',
      paths: ['src/runtime/'],
    });
    acquireClaim(testDir, {
      agent: 'helix',
      session: 'main:telegram:456',
      intent: 'their work',
      paths: ['src/tools/'],
    });

    const result = releaseClaim(testDir, 'spiral', 'main:telegram:123');
    expect(result.released).toBe(true);
    expect(existsSync(result.lockfilePath!)).toBe(true);

    const lockfile = readLockFile(result.lockfilePath!);
    expect(lockfile.claims).toHaveLength(1);
    expect(lockfile.claims[0].agent).toBe('helix');
  });
});

// ─── checkLock ────────────────────────────────────────────────────────────────

describe('checkLock', () => {
  it('returns unlocked when no lockfile', () => {
    const result = checkLock(join(testDir, 'src/boot.ts'), 'spiral', 'main:telegram:123');
    expect(result.locked).toBe(false);
  });

  it('returns locked when another agent has a conflicting claim', () => {
    acquireClaim(testDir, {
      agent: 'helix',
      session: 'main:telegram:456',
      intent: 'working',
      paths: ['src/runtime/'],
    });

    const result = checkLock(
      join(testDir, 'src/runtime/boot.ts'),
      'spiral',
      'main:telegram:123',
    );

    expect(result.locked).toBe(true);
    expect(result.conflicts).toHaveLength(1);
  });

  it('returns unlocked for own claims', () => {
    acquireClaim(testDir, {
      agent: 'spiral',
      session: 'main:telegram:123',
      intent: 'my work',
      paths: ['src/runtime/'],
    });

    const result = checkLock(
      join(testDir, 'src/runtime/boot.ts'),
      'spiral',
      'main:telegram:123',
    );

    expect(result.locked).toBe(false);
  });
});

// ─── withLockCheck wrapper ────────────────────────────────────────────────────

describe('withLockCheck', () => {
  const mockWriteTool: ToolDefinition = {
    name: 'write',
    description: 'test write',
    parameters: { type: 'object', properties: { path: { type: 'string' }, content: { type: 'string' } }, required: ['path', 'content'] },
    async handler(): Promise<ToolResult> {
      return { status: 'success', data: { written: true } };
    },
  };

  it('allows write when no lock exists', async () => {
    const wrapped = withLockCheck(mockWriteTool, 'spiral');
    const ctx = { sessionKey: 'main:telegram:123', workspaceDir: testDir, bus: {} as any };
    const result = await wrapped.handler({ path: 'src/boot.ts', content: 'hello' }, ctx);
    expect(result.status).toBe('success');
  });

  it('blocks write when another agent has a conflicting claim', async () => {
    acquireClaim(testDir, {
      agent: 'helix',
      session: 'main:telegram:456',
      intent: 'working',
      paths: ['src/'],
    });

    const wrapped = withLockCheck(mockWriteTool, 'spiral');
    const ctx = { sessionKey: 'main:telegram:123', workspaceDir: testDir, bus: {} as any };
    const result = await wrapped.handler({ path: 'src/boot.ts', content: 'hello' }, ctx);
    expect(result.status).toBe('error');
    expect(result.error).toContain('LOCKED');
  });

  it('allows write for own claim', async () => {
    acquireClaim(testDir, {
      agent: 'spiral',
      session: 'main:telegram:123',
      intent: 'my work',
      paths: ['src/'],
    });

    const wrapped = withLockCheck(mockWriteTool, 'spiral');
    const ctx = { sessionKey: 'main:telegram:123', workspaceDir: testDir, bus: {} as any };
    const result = await wrapped.handler({ path: 'src/boot.ts', content: 'hello' }, ctx);
    expect(result.status).toBe('success');
  });
});

// ─── withExecAdvisory wrapper ─────────────────────────────────────────────────

describe('withExecAdvisory', () => {
  const mockExecTool: ToolDefinition = {
    name: 'exec',
    description: 'test exec',
    parameters: { type: 'object', properties: { command: { type: 'string' } }, required: ['command'] },
    async handler(): Promise<ToolResult> {
      return { status: 'success', data: { taskId: 'test', pid: 1234 } };
    },
  };

  it('passes through when no lock exists', async () => {
    const wrapped = withExecAdvisory(mockExecTool, 'spiral');
    const ctx = { sessionKey: 'main:telegram:123', workspaceDir: testDir, bus: {} as any };
    const result = await wrapped.handler({ command: 'ls' }, ctx);
    expect(result.status).toBe('success');
    expect((result.data as any).lockAdvisory).toBeUndefined();
  });

  it('includes advisory when another agent has claims', async () => {
    acquireClaim(testDir, {
      agent: 'helix',
      session: 'main:telegram:456',
      intent: 'working',
      paths: ['src/'],
    });

    const wrapped = withExecAdvisory(mockExecTool, 'spiral');
    const ctx = { sessionKey: 'main:telegram:123', workspaceDir: testDir, bus: {} as any };
    const result = await wrapped.handler({ command: 'ls' }, ctx);
    expect(result.status).toBe('success');
    expect((result.data as any).lockAdvisory).toContain('ADVISORY');
    expect((result.data as any).lockAdvisory).toContain('helix');
  });
});
