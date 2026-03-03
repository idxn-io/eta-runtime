/**
 * src/runtime/__tests__/command-router.test.ts
 *
 * Tests for CommandRouter slash command handling.
 *
 * Coverage:
 *  ✓ Handles /status in DM
 *  ✓ Handles /status@BotName in group chat (strips @suffix)
 *  ✓ Ignores non-command messages
 *  ✓ Ignores unknown commands
 *  ✓ /stop cancels inference
 *  ✓ /help returns help text
 *  ✓ /model shows current model
 *  ✓ Commands with args work after @suffix stripping
 */

import {
  describe, it, expect, vi, beforeEach,
} from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { EventBus } from '../../core/event-bus.js';
import { MessageReceivedEvent, MessageSendEvent } from '../../core/event-types.js';
import { CommandRouter } from '../command-router.js';
import type { AgentConfig } from '../types.js';
import { SessionManager } from '../../sessions/session-manager.js';
import { SessionStore } from '../../sessions/session-store.js';
import { TokenEstimator } from '../../sessions/token-estimator.js';

// ─── Helpers ──────────────────────────────────────────────────────────────────

function makeTmpDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'uorch-cmd-test-'));
}

function makeConfig(sessionsDir: string): AgentConfig {
  return {
    id: 'test-agent',
    name: 'TestBot',
    model: 'opus',
    contextWindow: 200000,
    compactionThreshold: 0.8,
    maxToolIterations: 25,
    channels: [],
    providers: [],
    sessionsDir,
    workspaceDir: sessionsDir,
    aliases: {
      opus: 'anthropic/claude-opus-4',
      sonnet: 'anthropic/claude-sonnet-4',
    },
    persona: {
      contextFiles: [],
      memoryFiles: [],
      longTermMemory: false,
    },
  };
}

function makeSessionManager(sessionsDir: string): SessionManager {
  fs.mkdirSync(sessionsDir, { recursive: true });
  const store = new SessionStore({ sessionsDir });
  const estimator = new TokenEstimator();
  const bus = new EventBus();
  return new SessionManager(store, estimator, bus, {
    contextWindow: 200000,
    softThreshold: 0.8,
    hardThreshold: 0.9,
  });
}

function makeEvent(content: string, channel = 'telegram', userId = '12345'): MessageReceivedEvent {
  return new MessageReceivedEvent(channel, userId, content, undefined, undefined, 'test');
}

// ─── Tests ────────────────────────────────────────────────────────────────────

describe('CommandRouter', () => {
  let bus: EventBus;
  let sessionManager: SessionManager;
  let config: AgentConfig;
  let router: CommandRouter;
  let tmpDir: string;
  let sentMessages: MessageSendEvent[];

  beforeEach(() => {
    tmpDir = makeTmpDir();
    bus = new EventBus();
    config = makeConfig(tmpDir);
    sessionManager = makeSessionManager(tmpDir);

    // Create a mock tool registry
    const toolRegistry = { getSchemas: vi.fn().mockReturnValue([]) } as any;

    router = new CommandRouter(config, bus, sessionManager, toolRegistry);

    // Capture sent messages
    sentMessages = [];
    bus.subscribe(MessageSendEvent, (event: MessageSendEvent) => {
      sentMessages.push(event);
    });
  });

  // ─── Basic command recognition ───────────────────────────────────────────

  it('handles /status in DM', async () => {
    const event = makeEvent('/status');
    const sessionKey = 'main:telegram:12345';

    sessionManager.getOrCreate(sessionKey, 'test-agent');

    const handled = await router.handle(event, sessionKey);
    expect(handled).toBe(true);
    expect(sentMessages).toHaveLength(1);
    expect(sentMessages[0].content).toContain('TestBot');
    expect(sentMessages[0].content).toContain('opus');
  });

  it('handles /status@BotName in group chat (strips @suffix)', async () => {
    const event = makeEvent('/status@MicroOrch_Spiralbot');
    const sessionKey = 'main:telegram:-100123456';

    sessionManager.getOrCreate(sessionKey, 'test-agent');

    const handled = await router.handle(event, sessionKey);
    expect(handled).toBe(true);
    expect(sentMessages).toHaveLength(1);
    expect(sentMessages[0].content).toContain('TestBot');
  });

  it('handles /status@AnyBotName with mixed case', async () => {
    const event = makeEvent('/STATUS@SomeBOT');
    const sessionKey = 'main:telegram:-100123456';

    sessionManager.getOrCreate(sessionKey, 'test-agent');

    const handled = await router.handle(event, sessionKey);
    expect(handled).toBe(true);
  });

  // ─── Non-commands fall through ───────────────────────────────────────────

  it('returns false for non-command messages', async () => {
    const event = makeEvent('Hello world');
    const handled = await router.handle(event, 'main:telegram:12345');
    expect(handled).toBe(false);
    expect(sentMessages).toHaveLength(0);
  });

  it('returns false for unknown commands', async () => {
    const event = makeEvent('/unknown');
    const handled = await router.handle(event, 'main:telegram:12345');
    expect(handled).toBe(false);
  });

  it('returns false for unknown commands with @suffix', async () => {
    const event = makeEvent('/banana@MicroOrch_Spiralbot');
    const handled = await router.handle(event, 'main:telegram:12345');
    expect(handled).toBe(false);
  });

  // ─── /help ───────────────────────────────────────────────────────────────

  it('handles /help', async () => {
    const event = makeEvent('/help');
    const handled = await router.handle(event, 'main:telegram:12345');
    expect(handled).toBe(true);
    expect(sentMessages[0].content).toContain('/status');
    expect(sentMessages[0].content).toContain('/stop');
  });

  it('handles /help@BotName in group', async () => {
    const event = makeEvent('/help@infinity_air_helix_bot');
    const handled = await router.handle(event, 'main:telegram:-100123456');
    expect(handled).toBe(true);
    expect(sentMessages[0].content).toContain('/status');
  });

  // ─── /stop ───────────────────────────────────────────────────────────────

  it('handles /stop with no cancellation configured', async () => {
    const event = makeEvent('/stop');
    const handled = await router.handle(event, 'main:telegram:12345');
    expect(handled).toBe(true);
    expect(sentMessages[0].content).toContain('Cancellation not configured');
  });

  it('handles /stop with nothing running', async () => {
    // When cancel function is set but nothing is in-flight, returns "Nothing running"
    router.setCancelInference(vi.fn().mockReturnValue(false));

    const event = makeEvent('/stop');
    const handled = await router.handle(event, 'main:telegram:12345');
    expect(handled).toBe(true);
    expect(sentMessages[0].content).toContain('Nothing running');
  });

  it('handles /stop@BotName', async () => {
    const event = makeEvent('/stop@MicroOrch_Spiralbot');
    const handled = await router.handle(event, 'main:telegram:-100123456');
    expect(handled).toBe(true);
  });

  it('/stop cancels inference when cancellation is configured', async () => {
    const cancelFn = vi.fn().mockReturnValue(true);
    router.setCancelInference(cancelFn);

    const event = makeEvent('/stop@MicroOrch_Spiralbot');
    const sessionKey = 'main:telegram:-100123456';

    const handled = await router.handle(event, sessionKey);
    expect(handled).toBe(true);
    expect(cancelFn).toHaveBeenCalledWith(sessionKey);
    expect(sentMessages[0].content).toContain('cancelled');
  });

  // ─── /model with args after @suffix ──────────────────────────────────────

  it('handles /model with no args', async () => {
    const event = makeEvent('/model');
    const handled = await router.handle(event, 'main:telegram:12345');
    expect(handled).toBe(true);
    expect(sentMessages[0].content).toContain('opus');
  });

  it('handles /model with alias arg', async () => {
    const event = makeEvent('/model sonnet');
    const handled = await router.handle(event, 'main:telegram:12345');
    expect(handled).toBe(true);
    expect(sentMessages[0].content).toContain('sonnet');
  });

  it('handles /model@BotName with alias arg in group', async () => {
    const event = makeEvent('/model@MicroOrch_Spiralbot sonnet');
    const handled = await router.handle(event, 'main:telegram:-100123456');
    expect(handled).toBe(true);
    expect(sentMessages[0].content).toContain('sonnet');
  });

  // ─── /reset ──────────────────────────────────────────────────────────────

  it('handles /reset@BotName in group', async () => {
    const event = makeEvent('/reset@MicroOrch_Spiralbot');
    const sessionKey = 'main:telegram:-100123456';

    sessionManager.getOrCreate(sessionKey, 'test-agent');

    const handled = await router.handle(event, sessionKey);
    expect(handled).toBe(true);
    expect(sentMessages[0].content).toContain('Session cleared');
  });

  // ─── /update ──────────────────────────────────────────────────────────────

  it('handles /update (reports cannot locate if repo dir missing)', async () => {
    const event = makeEvent('/update');
    const handled = await router.handle(event, 'main:telegram:12345');
    expect(handled).toBe(true);
    // In test environment, resolveRepoDir won't find a .git directory
    // above the temp dir, so it should report the error gracefully
    expect(sentMessages[0].content).toMatch(/updating|Cannot locate/);
  });

  it('handles /update@BotName in group', async () => {
    const event = makeEvent('/update@MicroOrch_Spiralbot');
    const handled = await router.handle(event, 'main:telegram:-100123456');
    expect(handled).toBe(true);
  });

  // ─── Edge cases ──────────────────────────────────────────────────────────

  it('handles bare / without crashing', async () => {
    const event = makeEvent('/');
    const handled = await router.handle(event, 'main:telegram:12345');
    // '/' with nothing after isn't a known command
    expect(handled).toBe(false);
  });

  it('handles /status@ (empty bot name) as /status', async () => {
    const event = makeEvent('/status@');
    const sessionKey = 'main:telegram:12345';
    sessionManager.getOrCreate(sessionKey, 'test-agent');

    const handled = await router.handle(event, sessionKey);
    expect(handled).toBe(true);
  });
});
