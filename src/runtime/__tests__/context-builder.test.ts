/**
 * src/runtime/__tests__/context-builder.test.ts
 *
 * Tests for ContextBuilder: system prompt assembly, token budget, file ordering,
 * missing file handling, MEMORY.md gating.
 *
 * Coverage:
 *  ✓ Builds system prompt from config files in declared order
 *  ✓ Injects runtime context (date, model, session key, budget)
 *  ✓ Wraps each file in a labelled section header
 *  ✓ Missing files are skipped without crashing (graceful degradation)
 *  ✓ MEMORY.md injected when longTermMemory=true
 *  ✓ MEMORY.md skipped when longTermMemory=false
 *  ✓ MEMORY.md hard-capped at 20 000 chars
 *  ✓ System prompt truncated when it exceeds 25% token budget
 *  ✓ memoryFiles='auto' resolves today + yesterday
 *  ✓ buildRuntimeContext returns date, model, session, budget
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { ContextBuilder } from '../context-builder.js';
import type { AgentConfig } from '../types.js';
import { SessionManager } from '../../sessions/index.js';
import { SessionStore, TokenEstimator } from '../../sessions/index.js';
import { EventBus } from '../../core/index.js';

// ─── Helpers ──────────────────────────────────────────────────────────────────

function makeTmpDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'uorch-ctx-test-'));
}

function makeConfig(workspaceDir: string, overrides?: Partial<AgentConfig>): AgentConfig {
  return {
    id: 'test-agent',
    name: 'Test Agent',
    model: 'test-model',
    contextWindow: 4000,
    compactionThreshold: 0.8,
    maxToolIterations: 25,
    workspaceDir,
    sessionsDir: path.join(workspaceDir, 'sessions'),
    providers: [],
    channels: [],
    aliases: {},
    persona: {
      basePrompt: undefined,
      contextFiles: [],
      memoryFiles: [],
      longTermMemory: false,
    },
    ...overrides,
  };
}

function makeSessionManager(workspaceDir: string, contextWindow = 4000): SessionManager {
  const sessionsDir = path.join(workspaceDir, 'sessions');
  fs.mkdirSync(sessionsDir, { recursive: true });
  const store = new SessionStore({ sessionsDir });
  const estimator = new TokenEstimator();
  const bus = new EventBus();
  return new SessionManager(store, estimator, bus, {
    contextWindow,
    softThreshold: 0.8,
    hardThreshold: 0.9,
  });
}

// ─── Tests ────────────────────────────────────────────────────────────────────

describe('ContextBuilder.buildSystemPrompt', () => {
  let workspaceDir: string;

  beforeEach(() => {
    workspaceDir = makeTmpDir();
  });

  afterEach(() => {
    fs.rmSync(workspaceDir, { recursive: true, force: true });
  });

  it('includes files in declared order', async () => {
    fs.writeFileSync(path.join(workspaceDir, 'A.md'), 'Content of A');
    fs.writeFileSync(path.join(workspaceDir, 'B.md'), 'Content of B');

    const config = makeConfig(workspaceDir, {
      persona: { contextFiles: ['A.md', 'B.md'], memoryFiles: [], longTermMemory: false },
    });
    const sm = makeSessionManager(workspaceDir);
    const builder = new ContextBuilder(config);

    const prompt = await builder.buildSystemPrompt('test-session', 'telegram', sm);

    const aIdx = prompt.indexOf('Content of A');
    const bIdx = prompt.indexOf('Content of B');
    expect(aIdx).toBeGreaterThan(-1);
    expect(bIdx).toBeGreaterThan(-1);
    expect(aIdx).toBeLessThan(bIdx);
  });

  it('wraps each file in a labelled section', async () => {
    fs.writeFileSync(path.join(workspaceDir, 'AGENTS.md'), 'agent guidelines');

    const config = makeConfig(workspaceDir, {
      persona: { contextFiles: ['AGENTS.md'], memoryFiles: [], longTermMemory: false },
    });
    const sm = makeSessionManager(workspaceDir);
    const builder = new ContextBuilder(config);

    const prompt = await builder.buildSystemPrompt('test-session', 'browser', sm);

    expect(prompt).toContain('## AGENTS.md');
    expect(prompt).toContain('agent guidelines');
  });

  it('skips missing files without crashing', async () => {
    const consoleWarn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    const config = makeConfig(workspaceDir, {
      persona: {
        contextFiles: ['DOES_NOT_EXIST.md', 'ALSO_MISSING.md'],
        memoryFiles: [],
        longTermMemory: false,
      },
    });
    const sm = makeSessionManager(workspaceDir);
    const builder = new ContextBuilder(config);

    // Should not throw
    const prompt = await builder.buildSystemPrompt('test-session', 'telegram', sm);

    expect(prompt).toBeDefined();
    expect(consoleWarn).toHaveBeenCalled();
    consoleWarn.mockRestore();
  });

  it('injects MEMORY.md when longTermMemory=true', async () => {
    fs.writeFileSync(path.join(workspaceDir, 'MEMORY.md'), 'long term memory content');

    const config = makeConfig(workspaceDir, {
      persona: { contextFiles: [], memoryFiles: [], longTermMemory: true },
    });
    const sm = makeSessionManager(workspaceDir);
    const builder = new ContextBuilder(config);

    const prompt = await builder.buildSystemPrompt('test-session', 'telegram', sm);

    expect(prompt).toContain('long term memory content');
  });

  it('skips MEMORY.md when longTermMemory=false', async () => {
    fs.writeFileSync(path.join(workspaceDir, 'MEMORY.md'), 'long term memory content');

    const config = makeConfig(workspaceDir, {
      persona: { contextFiles: [], memoryFiles: [], longTermMemory: false },
    });
    const sm = makeSessionManager(workspaceDir);
    const builder = new ContextBuilder(config);

    const prompt = await builder.buildSystemPrompt('test-session', 'telegram', sm);

    expect(prompt).not.toContain('long term memory content');
  });

  it('hard-caps MEMORY.md at 20 000 chars', async () => {
    const longMemory = 'x'.repeat(25_000);
    fs.writeFileSync(path.join(workspaceDir, 'MEMORY.md'), longMemory);

    const config = makeConfig(workspaceDir, {
      // Large context so budget isn't the limiting factor
      contextWindow: 100_000,
      persona: { contextFiles: [], memoryFiles: [], longTermMemory: true },
    });
    const sm = makeSessionManager(workspaceDir, 100_000);
    const builder = new ContextBuilder(config);

    const prompt = await builder.buildSystemPrompt('test-session', 'telegram', sm);

    // The prompt should not contain all 25 000 x's
    const xCount = (prompt.match(/x/g) ?? []).length;
    expect(xCount).toBeLessThanOrEqual(20_000);
  });

  it('includes runtime context block with model name and session key', async () => {
    const config = makeConfig(workspaceDir, {
      model: 'my-test-model',
      persona: { contextFiles: [], memoryFiles: [], longTermMemory: false },
    });
    const sm = makeSessionManager(workspaceDir);
    const builder = new ContextBuilder(config);

    const prompt = await builder.buildSystemPrompt('my-session-key', 'telegram', sm);

    expect(prompt).toContain('my-test-model');
    expect(prompt).toContain('my-session-key');
  });

  it('injects explicit memoryFiles list', async () => {
    const memDir = path.join(workspaceDir, 'memory');
    fs.mkdirSync(memDir);
    fs.writeFileSync(path.join(memDir, '2026-01-01.md'), 'daily note content');

    const config = makeConfig(workspaceDir, {
      contextWindow: 100_000,
      persona: {
        contextFiles: [],
        memoryFiles: ['memory/2026-01-01.md'],
        longTermMemory: false,
      },
    });
    const sm = makeSessionManager(workspaceDir, 100_000);
    const builder = new ContextBuilder(config);

    const prompt = await builder.buildSystemPrompt('test-session', 'telegram', sm);

    expect(prompt).toContain('daily note content');
  });

  it("memoryFiles='auto' resolves today and yesterday paths", async () => {
    // Create two daily log files matching today + yesterday dates
    const memDir = path.join(workspaceDir, 'memory');
    fs.mkdirSync(memDir);

    const now = new Date();
    const yesterday = new Date(now);
    yesterday.setDate(yesterday.getDate() - 1);

    const todayStr = now.toLocaleDateString('en-CA', { timeZone: 'America/New_York' });
    const yestStr = yesterday.toLocaleDateString('en-CA', { timeZone: 'America/New_York' });

    fs.writeFileSync(path.join(memDir, `${todayStr}.md`), 'today log');
    fs.writeFileSync(path.join(memDir, `${yestStr}.md`), 'yesterday log');

    const config = makeConfig(workspaceDir, {
      contextWindow: 100_000,
      persona: { contextFiles: [], memoryFiles: 'auto', longTermMemory: false },
    });
    const sm = makeSessionManager(workspaceDir, 100_000);
    const builder = new ContextBuilder(config);

    const prompt = await builder.buildSystemPrompt('test-session', 'telegram', sm);

    expect(prompt).toContain('today log');
    expect(prompt).toContain('yesterday log');
  });

  it('truncates context files when budget is tight', async () => {
    // Create many large files that together exceed the budget
    const largeContent = 'a'.repeat(5000);
    for (let i = 1; i <= 5; i++) {
      fs.writeFileSync(path.join(workspaceDir, `file${i}.md`), largeContent);
    }

    // Very small context window → system prompt budget = 25% of 200 * 4 = 200 chars
    const config = makeConfig(workspaceDir, {
      contextWindow: 200,
      persona: {
        contextFiles: ['file1.md', 'file2.md', 'file3.md', 'file4.md', 'file5.md'],
        memoryFiles: [],
        longTermMemory: false,
      },
    });
    const sm = makeSessionManager(workspaceDir, 200);
    const builder = new ContextBuilder(config);

    const prompt = await builder.buildSystemPrompt('test-session', 'telegram', sm);

    // Should NOT contain all 5 files fully
    const aCount = (prompt.match(/a/g) ?? []).length;
    expect(aCount).toBeLessThan(5 * 5000);
  });
});

// ─── buildRuntimeContext ──────────────────────────────────────────────────────

describe('ContextBuilder.buildRuntimeContext', () => {
  let workspaceDir: string;

  beforeEach(() => {
    workspaceDir = makeTmpDir();
  });

  afterEach(() => {
    fs.rmSync(workspaceDir, { recursive: true, force: true });
  });

  it('includes model, session key, date, and token budget', () => {
    const config = makeConfig(workspaceDir, {
      model: 'super-model',
      contextWindow: 10_000,
    });
    const sm = makeSessionManager(workspaceDir, 10_000);
    const builder = new ContextBuilder(config);

    // Create a session so getTokenBudget works
    sm.getOrCreate('my-session', 'test-agent');

    const block = builder.buildRuntimeContext('my-session', 'telegram', sm);

    expect(block).toContain('super-model');
    expect(block).toContain('my-session');
    expect(block).toContain('telegram');
    // Should contain a year (rough date check)
    expect(block).toMatch(/202\d/);
    // Should mention token budget
    expect(block).toMatch(/token/i);
  });
});
