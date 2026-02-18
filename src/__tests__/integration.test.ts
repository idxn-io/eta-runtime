/**
 * src/__tests__/integration.test.ts
 *
 * End-to-end integration tests for the Eta inference loop and session
 * compaction, running against a real NVIDIA NIM endpoint.
 *
 * Usage:
 *   NIM_API_KEY=<your-key> npm test -- src/__tests__/integration.test.ts
 *
 * The entire suite is skipped when NIM_API_KEY is not set so CI stays clean.
 *
 * What is exercised end-to-end:
 * - Test 1: EventBus → SessionManager (real disk I/O) → ModelRouter (real HTTP) →
 *           ToolRegistry (get_current_time) → InferenceLoop → back to SessionManager
 *   Verifies the full user → assistant (toolCall) → tool result → assistant flow.
 *
 * - Test 2: Same wiring with a tiny contextWindow (500 tokens) so shouldCompact()
 *   returns true after adding 20 moderate messages.  Calls sessionManager.compact()
 *   which triggers a real summarisation call to NIM and rewrites the session.
 *   Verifies the message list is shorter and contains a summary entry.
 *
 * Design notes:
 * - Each describe block gets its own isolated temp directory, cleaned up in afterAll
 * - Timeouts are 30 s (tests 1/2) and 45 s (compaction, two API calls)
 * - System prompt steers the model strongly toward tool use for stability
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Core
import { EventBus, messageToText } from '../core/index.js';

// Providers
import { OpenAICompatProvider } from '../providers/openai-compat.js';
import { ModelRouter } from '../providers/model-router.js';

// Sessions
import {
  SessionStore,
  SessionManager,
  TokenEstimator,
} from '../sessions/index.js';
import type { SessionConfig } from '../sessions/index.js';

// Tools
import { ToolRegistry } from '../tools/registry.js';
import { InferenceLoop } from '../tools/inference-loop.js';
import type { ToolContext, ToolDefinition } from '../tools/types.js';

// ─── Config ───────────────────────────────────────────────────────────────────

const NIM_BASE_URL = 'https://integrate.api.nvidia.com/v1';
/**
 * Model alias used throughout the tests.
 * The task spec requires this identifier; we register it as an alias that
 * resolves to the actual NIM catalog model ID (meta/llama-3.1-8b-instruct).
 */
const NIM_MODEL = 'nvidia/llama-3.1-8b-instruct';
/** The model ID that NVIDIA NIM actually recognises in its catalog */
const NIM_CATALOG_MODEL = 'meta/llama-3.1-8b-instruct';
const NIM_PROVIDER_ID = 'nim';
/** Alias used internally by Compactor for summarisation calls */
const SUMMARY_ALIAS = 'summary-default';

const nimApiKey = process.env['NIM_API_KEY'];
const hasKey = !!nimApiKey;

// ─── Helpers ──────────────────────────────────────────────────────────────────

function makeTempDir(): string {
  return mkdtempSync(join(tmpdir(), 'uorch-integ-'));
}

function removeTempDir(dir: string): void {
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch {
    // best-effort cleanup
  }
}

interface Harness {
  bus: EventBus;
  sessionManager: SessionManager;
  router: ModelRouter;
  registry: ToolRegistry;
  loop: InferenceLoop;
}

/**
 * Build a fully-wired test harness.
 * Each call creates fresh instances — no state leaks between tests.
 */
function buildHarness(options: {
  sessionsDir: string;
  contextWindow?: number;
  softThreshold?: number;
}): Harness {
  const {
    sessionsDir,
    contextWindow = 100_000,
    softThreshold = 0.8,
  } = options;

  const config: SessionConfig = {
    contextWindow,
    softThreshold,
    hardThreshold: 0.95,
  };

  const bus = new EventBus();
  const store = new SessionStore({ sessionsDir });
  const estimator = new TokenEstimator();
  const sessionManager = new SessionManager(store, estimator, bus, config);

  // OpenAI-compat provider pointing at NIM
  const provider = new OpenAICompatProvider({
    apiKey: nimApiKey!,
    baseUrl: NIM_BASE_URL,
    providerId: NIM_PROVIDER_ID,
    defaultModel: NIM_CATALOG_MODEL,
  });

  const router = new ModelRouter();
  router.registerProvider(provider);
  // Map the alias the tests use → the real NIM catalog model ID.
  // ModelRouter.resolveModel() looks up the alias first, so the API call
  // uses NIM_CATALOG_MODEL ('meta/llama-3.1-8b-instruct') while the test
  // code addresses it as 'nvidia/llama-3.1-8b-instruct'.
  router.registerAlias(NIM_MODEL, NIM_CATALOG_MODEL, NIM_PROVIDER_ID);
  // Compactor routes through 'summary-default' — wire it to the same NIM model
  router.registerAlias(SUMMARY_ALIAS, NIM_CATALOG_MODEL, NIM_PROVIDER_ID);

  const registry = new ToolRegistry();
  const loop = new InferenceLoop();

  return { bus, sessionManager, router, registry, loop };
}

function makeContext(bus: EventBus, workspaceDir: string, sessionKey: string): ToolContext {
  return { sessionKey, workspaceDir, bus };
}

// ─── Informational todo when key is absent ────────────────────────────────────

if (!hasKey) {
  describe('Integration tests (skipped — NIM_API_KEY not set)', () => {
    it.todo('set NIM_API_KEY=<key> to run integration tests against NVIDIA NIM');
  });
}

// ─── Test 1: Full inference loop with tool call ───────────────────────────────

describe.skipIf(!hasKey)('Integration: NIM inference loop with tool call', () => {
  let tempDir: string;
  let harness: Harness;

  const SESSION_KEY = 'integration:tool-call:1';
  const AGENT_ID = 'test-agent';

  /** Deterministic tool — returns a fixed datetime so assertions are stable */
  const getCurrentTimeTool: ToolDefinition = {
    name: 'get_current_time',
    description:
      'Returns the current date and time in UTC. ' +
      'Call this tool whenever the user asks what the current time or date is.',
    parameters: {
      type: 'object',
      properties: {},
      required: [],
    },
    handler: async () => ({
      status: 'success' as const,
      data: {
        datetime: '2026-02-18T14:30:00Z',
        timezone: 'UTC',
        readable: 'Wednesday, February 18, 2026 at 2:30 PM UTC',
      },
    }),
  };

  beforeAll(() => {
    tempDir = makeTempDir();
    harness = buildHarness({ sessionsDir: tempDir });
    harness.registry.register(getCurrentTimeTool);
  });

  afterAll(() => {
    removeTempDir(tempDir);
  });

  it(
    'runs full cycle: user → assistant (toolCall) → tool result → assistant (final)',
    async () => {
      const { bus, sessionManager, router, registry, loop } = harness;

      // 1. Create session and seed messages
      sessionManager.getOrCreate(SESSION_KEY, AGENT_ID);
      sessionManager.addMessage(SESSION_KEY, {
        role: 'system',
        content:
          'You are a helpful assistant. You have access to tools. ' +
          'You MUST use the get_current_time tool when the user asks about the time or date. ' +
          'Never answer time questions from memory — always call the tool first.',
      });
      sessionManager.addMessage(SESSION_KEY, {
        role: 'user',
        content:
          'What is the current date and time? Please use the get_current_time tool to find out.',
      });

      // 2. Run the inference loop against the real NIM endpoint
      const ctx = makeContext(bus, tempDir, SESSION_KEY);
      const finalContent = await loop.run(
        SESSION_KEY,
        NIM_MODEL,
        sessionManager,
        router,
        registry,
        ctx,
      );

      // 3. Final response must be a non-empty string
      expect(typeof finalContent).toBe('string');
      expect(finalContent.length).toBeGreaterThan(0);

      // 4. Inspect message history: must contain all four phases
      const history = sessionManager.getHistory(SESSION_KEY);

      // system + user + at least one assistant + one tool message + final assistant
      expect(history.length).toBeGreaterThanOrEqual(4);

      // Last message is the final assistant response
      const lastMsg = history.at(-1)!;
      expect(lastMsg.role).toBe('assistant');
      expect(lastMsg.content).toBe(finalContent);

      // An intermediate assistant message must have requested get_current_time
      const assistantWithTool = history.find(
        (m) => m.role === 'assistant' && m.toolCalls && m.toolCalls.length > 0,
      );
      expect(assistantWithTool).toBeDefined();
      expect(assistantWithTool!.toolCalls![0]!.name).toBe('get_current_time');

      // A tool-role message must carry the result (non-error)
      const toolMsg = history.find(
        (m) => m.role === 'tool' && m.toolResults && m.toolResults.length > 0,
      );
      expect(toolMsg).toBeDefined();
      expect(toolMsg!.toolResults![0]!.isError).toBeFalsy();

      // 5. Final response should be non-empty and the tool should have been called.
      // We don't assert on specific content — LLM output is non-deterministic.
      // The structural assertions above (4-phase message sequence, tool result present)
      // are the real integration proof. Content is gravy.
      expect(finalContent.length).toBeGreaterThan(0);
    },
    30_000,
  );
});

// ─── Test 2: Compaction end-to-end ────────────────────────────────────────────

describe.skipIf(!hasKey)('Integration: session compaction end-to-end', () => {
  let tempDir: string;
  let harness: Harness;

  const SESSION_KEY = 'integration:compact:1';
  const AGENT_ID = 'test-agent';

  // Small context window so shouldCompact() fires quickly.
  // contextWindow=500, softThreshold=0.8 → compact when totalTokens > 400.
  // TokenEstimator uses Math.ceil(chars/4).
  // Each message below is ~160 chars → ~40 tokens.
  // 20 messages × 40 tokens = ~800 tokens > 400 → shouldCompact() === true.
  const CONTEXT_WINDOW = 500;

  beforeAll(() => {
    tempDir = makeTempDir();
    harness = buildHarness({
      sessionsDir: tempDir,
      contextWindow: CONTEXT_WINDOW,
      softThreshold: 0.8,
    });
  });

  afterAll(() => {
    removeTempDir(tempDir);
  });

  it(
    'shouldCompact fires after loading messages; compact() reduces count and inserts summary',
    async () => {
      const { sessionManager, router } = harness;

      // 1. Create the session
      sessionManager.getOrCreate(SESSION_KEY, AGENT_ID);

      // 2. Add 20 alternating user/assistant messages of moderate length
      const topics = [
        'Ancient Rome rose from a small village to dominate the Mediterranean world over several centuries of expansion.',
        'The Roman Republic was governed by elected consuls, a senate of wealthy citizens, and assemblies of the people.',
        'Julius Caesar crossed the Rubicon in 49 BC, sparking a civil war that ultimately ended the Republic.',
        'Augustus became the first Roman Emperor in 27 BC after defeating Mark Antony and Cleopatra at Actium.',
        'Roman legions were among the most disciplined fighting forces of the ancient world with strict training regimes.',
        'The Colosseum in Rome could hold up to 80,000 spectators and hosted gladiatorial combat and animal hunts.',
        'Roman engineers built over 80,000 km of roads that connected the empire from Britain to Mesopotamia.',
        'Aqueducts brought fresh water to Roman cities using gravity flow over distances of many kilometers.',
        'Latin evolved into the Romance languages: Italian, Spanish, French, Portuguese, and Romanian.',
        'Christianity spread through the Roman Empire and became the official state religion under Emperor Theodosius.',
      ];

      for (const topic of topics) {
        sessionManager.addMessage(SESSION_KEY, {
          role: 'user',
          content: `Can you tell me about: ${topic}`,
        });
        sessionManager.addMessage(SESSION_KEY, {
          role: 'assistant',
          content: topic,
        });
      }

      // 3. Verify shouldCompact is true
      expect(sessionManager.shouldCompact(SESSION_KEY)).toBe(true);

      const beforeCount = sessionManager.getHistory(SESSION_KEY).length;
      // Sanity: we added 20 messages (10 user + 10 assistant)
      expect(beforeCount).toBe(20);

      // 4. Compact — makes a real NIM API call to generate the summary
      await sessionManager.compact(SESSION_KEY, router);

      // 5. Message count must be strictly reduced
      const afterHistory = sessionManager.getHistory(SESSION_KEY);
      expect(afterHistory.length).toBeLessThan(beforeCount);

      // 6. A summary system message must be present
      //    Compactor injects: "[Conversation summary — N earlier messages compacted]\n\n<text>"
      const summaryMsg = afterHistory.find(
        (m) =>
          m.role === 'system' &&
          messageToText(m.content).includes('[Conversation summary'),
      );
      expect(summaryMsg).toBeDefined();
      // Summary body must not be empty
      const summaryBody = messageToText(summaryMsg!.content).split('\n\n').slice(1).join('\n\n').trim();
      expect(summaryBody.length).toBeGreaterThan(0);
    },
    45_000, // compaction involves one extra API call for the summary
  );
});
