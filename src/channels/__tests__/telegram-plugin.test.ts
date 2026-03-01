/**
 * src/channels/__tests__/telegram-plugin.test.ts
 *
 * Tests for the Telegram channel plugin.
 *
 * Coverage matrix:
 *  ✓ capabilities() returns the expected shape
 *  ✓ start() wires bot handlers and bus subscriptions
 *  ✓ stop() cleans up subscriptions, timers, and stops polling
 *  ✓ Authorized text message → MessageReceivedEvent emitted on bus
 *  ✓ Unauthorized user → event NOT emitted (silently dropped)
 *  ✓ Voice message → MediaAttachment with audio/ogg type
 *  ✓ Photo message → MediaAttachment with image/jpeg type
 *  ✓ Document message → MediaAttachment with document mime type
 *  ✓ MessageSendEvent (channel=telegram) → bot.api.sendMessage called
 *  ✓ MessageSendEvent (channel=other) → NOT forwarded
 *  ✓ Long message → split into multiple sendMessage calls
 *  ✓ HTML formatting applied to outbound content
 *  ✓ Streaming: first InferenceChunkEvent → sends placeholder message
 *  ✓ Streaming: subsequent chunks accumulated, debounced editMessageText called
 *  ✓ Streaming: final MessageSendEvent edits placeholder with complete content
 *  ✓ react() → bot.api.setMessageReaction called with correct args
 *  ✓ Inline buttons on MessageSendEvent → InlineKeyboard rendered
 *  ✓ Callback query from allowed user → MessageReceivedEvent emitted
 *  ✓ replyTo field on MessageSendEvent → reply_parameters set
 *
 * No real Telegram API calls are made — the bot is injected via botFactory.
 */

import {
  describe, it, expect, vi, beforeEach, afterEach, type Mock
} from 'vitest';
import { EventBus } from '../../core/event-bus.js';
import {
  MessageReceivedEvent,
  MessageSendEvent,
  InferenceChunkEvent,
} from '../../core/event-types.js';
import { TelegramChannelPlugin } from '../telegram/plugin.js';
import type { BotLike } from '../telegram/plugin.js';

// ─── Mock bot factory ─────────────────────────────────────────────────────────

interface MockBotApi {
  sendMessage: Mock;
  editMessageText: Mock;
  setMessageReaction: Mock;
  deleteMessage: Mock;
  getFile: Mock;
  sendChatAction: Mock;
  sendVoice: Mock;
  sendAudio: Mock;
  sendDocument: Mock;
  sendPhoto: Mock;
}

interface MockBot extends BotLike {
  api: MockBotApi;
  on: Mock;
  start: Mock;
  stop: Mock;
  isRunning: Mock;
  /** Handler map keyed by grammY filter string — populated by on() calls */
  _handlers: Map<string, (ctx: unknown) => Promise<void>>;
  /** Simulate an incoming update by calling the registered handler */
  _trigger(filter: string, ctx: unknown): Promise<void>;
}

let messageIdCounter = 100;

function createMockBot(): MockBot {
  const handlers = new Map<string, (ctx: unknown) => Promise<void>>();
  let running = false;

  const api: MockBotApi = {
    sendMessage: vi.fn().mockImplementation(() =>
      Promise.resolve({ message_id: ++messageIdCounter }),
    ),
    editMessageText: vi.fn().mockResolvedValue(true),
    setMessageReaction: vi.fn().mockResolvedValue(true),
    getFile: vi
      .fn()
      .mockResolvedValue({ file_path: 'voice/file_1.oga' }),
    deleteMessage: vi.fn().mockResolvedValue(true),
    sendChatAction: vi.fn().mockResolvedValue(true),
    sendVoice: vi.fn().mockImplementation(() =>
      Promise.resolve({ message_id: ++messageIdCounter }),
    ),
    sendAudio: vi.fn().mockImplementation(() =>
      Promise.resolve({ message_id: ++messageIdCounter }),
    ),
    sendDocument: vi.fn().mockImplementation(() =>
      Promise.resolve({ message_id: ++messageIdCounter }),
    ),
    sendPhoto: vi.fn().mockImplementation(() =>
      Promise.resolve({ message_id: ++messageIdCounter }),
    ),
  };

  const bot: MockBot = {
    api,
    on: vi.fn((filter: string, handler: (ctx: unknown) => Promise<void>) => {
      handlers.set(filter, handler);
    }),
    start: vi.fn().mockImplementation(() => {
      running = true;
      // Returns a promise that resolves only when stop() is called (simulated
      // by resolving immediately for test purposes)
      return Promise.resolve();
    }),
    stop: vi.fn().mockImplementation(() => {
      running = false;
      return Promise.resolve();
    }),
    isRunning: vi.fn(() => running),
    _handlers: handlers,
    async _trigger(filter: string, ctx: unknown): Promise<void> {
      const handler = handlers.get(filter);
      if (!handler) throw new Error(`No handler registered for filter: ${filter}`);
      await handler(ctx);
    },
  };

  return bot;
}

// ─── Mock fetch (for media downloads) ────────────────────────────────────────

const MOCK_AUDIO_BYTES = Buffer.from([0x4f, 0x67, 0x67, 0x53]); // OggS magic

function mockFetch(): void {
  vi.stubGlobal(
    'fetch',
    vi.fn().mockResolvedValue({
      ok: true,
      arrayBuffer: () => Promise.resolve(MOCK_AUDIO_BYTES.buffer.slice(0)),
    }),
  );
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

const ALLOWED_USER = 111111;
const BLOCKED_USER = 999999;
const CHAT_ID = 555555;
const TOKEN = 'test-bot-token';

function makePlugin(overrides?: { allowlist?: number[]; streamDebounceMs?: number }): {
  plugin: TelegramChannelPlugin;
  bot: MockBot;
} {
  const bot = createMockBot();
  const plugin = new TelegramChannelPlugin(
    {
      token: TOKEN,
      allowlist: overrides?.allowlist ?? [ALLOWED_USER],
      streamDebounceMs: overrides?.streamDebounceMs ?? 50,
      typingIndicator: false,  // disable in tests to avoid infinite timer loops
    },
    () => bot,
  );
  return { plugin, bot };
}

function makeTextCtx(overrides?: {
  userId?: number;
  chatId?: number;
  text?: string;
  messageId?: number;
  replyToId?: number;
}) {
  return {
    from: { id: overrides?.userId ?? ALLOWED_USER, username: 'alice', first_name: 'Alice' },
    chat: { id: overrides?.chatId ?? CHAT_ID },
    message: {
      message_id: overrides?.messageId ?? 42,
      text: overrides?.text ?? 'hello',
      reply_to_message: overrides?.replyToId ? { message_id: overrides.replyToId } : undefined,
    },
  };
}

// ─── Tests ────────────────────────────────────────────────────────────────────

describe('TelegramChannelPlugin', () => {
  let bus: EventBus;

  beforeEach(() => {
    bus = new EventBus();
    messageIdCounter = 100;
    vi.useFakeTimers();
  });

  afterEach(async () => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  // ── capabilities() ────────────────────────────────────────────────────────

  describe('capabilities()', () => {
    it('returns the expected shape', () => {
      const { plugin } = makePlugin();
      const caps = plugin.capabilities();
      expect(caps.reactions).toBe(true);
      expect(caps.inlineButtons).toBe(true);
      expect(caps.streaming).toBe(true);
      expect(caps.formatting).toBe('html');
      expect(caps.mediaTypes).toContain('audio');
      expect(caps.mediaTypes).toContain('image');
      expect(caps.mediaTypes).toContain('document');
    });
  });

  // ── Lifecycle ─────────────────────────────────────────────────────────────

  describe('start() / stop()', () => {
    it('start() calls bot.start()', async () => {
      const { plugin, bot } = makePlugin();
      await plugin.start(bus);
      expect(bot.start).toHaveBeenCalledOnce();
      await plugin.stop();
    });

    it('stop() calls bot.stop() when running', async () => {
      const { plugin, bot } = makePlugin();
      await plugin.start(bus);
      await plugin.stop();
      expect(bot.stop).toHaveBeenCalledOnce();
    });

    it('registers handlers for text, voice, photo, document, callback_query', async () => {
      const { plugin, bot } = makePlugin();
      await plugin.start(bus);
      expect(bot.on).toHaveBeenCalledWith('message:text', expect.any(Function));
      expect(bot.on).toHaveBeenCalledWith('message:voice', expect.any(Function));
      expect(bot.on).toHaveBeenCalledWith('message:photo', expect.any(Function));
      expect(bot.on).toHaveBeenCalledWith('message:document', expect.any(Function));
      expect(bot.on).toHaveBeenCalledWith('callback_query:data', expect.any(Function));
      await plugin.stop();
    });

    it('stop() is idempotent (no error on double stop)', async () => {
      const { plugin } = makePlugin();
      await plugin.start(bus);
      await plugin.stop();
      await expect(plugin.stop()).resolves.toBeUndefined();
    });
  });

  // ── Inbound: text messages ─────────────────────────────────────────────────

  describe('inbound text messages', () => {
    it('emits MessageReceivedEvent for allowed users', async () => {
      const { plugin } = makePlugin();
      await plugin.start(bus);

      const received: MessageReceivedEvent[] = [];
      bus.subscribe(MessageReceivedEvent, (e) => { received.push(e); });

      await bot_trigger(plugin, 'message:text', makeTextCtx());

      expect(received).toHaveLength(1);
      const evt = received[0]!;
      expect(evt.channel).toBe('telegram');
      expect(evt.userId).toBe(ALLOWED_USER.toString());
      expect(evt.content).toBe('hello');
      expect(evt.media).toBeUndefined();

      await plugin.stop();
    });

    it('silently drops messages from blocked users', async () => {
      const { plugin } = makePlugin();
      await plugin.start(bus);

      const received: MessageReceivedEvent[] = [];
      bus.subscribe(MessageReceivedEvent, (e) => { received.push(e); });

      await bot_trigger(plugin, 'message:text', makeTextCtx({ userId: BLOCKED_USER }));

      expect(received).toHaveLength(0);
      await plugin.stop();
    });

    it('includes replyTo when message is a reply', async () => {
      const { plugin } = makePlugin();
      await plugin.start(bus);

      const received: MessageReceivedEvent[] = [];
      bus.subscribe(MessageReceivedEvent, (e) => { received.push(e); });

      await bot_trigger(plugin, 'message:text', makeTextCtx({ replyToId: 77 }));

      expect(received[0]?.replyTo).toBe('77');
      await plugin.stop();
    });

    it('sets sessionKey as telegram:<userId>', async () => {
      const { plugin } = makePlugin();
      await plugin.start(bus);

      const received: MessageReceivedEvent[] = [];
      bus.subscribe(MessageReceivedEvent, (e) => { received.push(e); });

      await bot_trigger(plugin, 'message:text', makeTextCtx());

      expect(received[0]?.sessionKey).toBe(`telegram:${ALLOWED_USER}`);
      await plugin.stop();
    });
  });

  // ── Inbound: media messages ───────────────────────────────────────────────

  describe('inbound voice messages', () => {
    it('includes audio/ogg MediaAttachment', async () => {
      mockFetch();
      const { plugin } = makePlugin();
      await plugin.start(bus);

      const received: MessageReceivedEvent[] = [];
      bus.subscribe(MessageReceivedEvent, (e) => { received.push(e); });

      await bot_trigger(plugin, 'message:voice', {
        from: { id: ALLOWED_USER },
        chat: { id: CHAT_ID },
        message: {
          message_id: 50,
          voice: { file_id: 'voice_abc' },
          caption: 'transcribe this',
        },
      });

      const evt = received[0]!;
      expect(evt.content).toBe('transcribe this');
      expect(evt.media?.type).toBe('audio/ogg');
      expect(Buffer.isBuffer(evt.media?.data)).toBe(true);
      await plugin.stop();
    });
  });

  describe('inbound photo messages', () => {
    it('includes image/jpeg MediaAttachment for the largest photo', async () => {
      mockFetch();
      const { plugin } = makePlugin();
      await plugin.start(bus);

      const received: MessageReceivedEvent[] = [];
      bus.subscribe(MessageReceivedEvent, (e) => { received.push(e); });

      await bot_trigger(plugin, 'message:photo', {
        from: { id: ALLOWED_USER },
        chat: { id: CHAT_ID },
        message: {
          message_id: 51,
          photo: [
            { file_id: 'small_photo', width: 100, height: 100 },
            { file_id: 'large_photo', width: 1280, height: 720 },
          ],
          caption: '',
        },
      });

      const evt = received[0]!;
      expect(evt.media?.type).toBe('image/jpeg');
      await plugin.stop();
    });
  });

  describe('inbound document messages', () => {
    it('includes document MediaAttachment with mime type and filename', async () => {
      mockFetch();
      const { plugin } = makePlugin();
      await plugin.start(bus);

      const received: MessageReceivedEvent[] = [];
      bus.subscribe(MessageReceivedEvent, (e) => { received.push(e); });

      await bot_trigger(plugin, 'message:document', {
        from: { id: ALLOWED_USER },
        chat: { id: CHAT_ID },
        message: {
          message_id: 52,
          document: {
            file_id: 'doc_xyz',
            mime_type: 'application/pdf',
            file_name: 'report.pdf',
          },
          caption: '',
        },
      });

      const evt = received[0]!;
      expect(evt.media?.type).toBe('application/pdf');
      expect(evt.media?.filename).toBe('report.pdf');
      await plugin.stop();
    });
  });

  // ── Outbound: MessageSendEvent ────────────────────────────────────────────

  describe('outbound MessageSendEvent', () => {
    it('calls sendMessage for channel=telegram', async () => {
      const { plugin, bot } = makePlugin();
      await plugin.start(bus);

      // Establish userId→chatId mapping by simulating an inbound message
      await bot_trigger(plugin, 'message:text', makeTextCtx());

      const sendEvent = new MessageSendEvent(
        'telegram',
        ALLOWED_USER.toString(),
        'Hello world',
        undefined,
        undefined,
        'test',
      );
      await bus.emit(sendEvent);
      // Wait for the async handler to settle
      await vi.runAllTimersAsync();

      expect(bot.api.sendMessage).toHaveBeenCalledWith(
        CHAT_ID,
        'Hello world',
        expect.objectContaining({ parse_mode: 'HTML' }),
      );

      await plugin.stop();
    });

    it('does NOT forward events targeted at another channel', async () => {
      const { plugin, bot } = makePlugin();
      await plugin.start(bus);

      const sendEvent = new MessageSendEvent(
        'browser',
        '123',
        'ignored',
        undefined,
        undefined,
        'test',
      );
      await bus.emit(sendEvent);
      await vi.runAllTimersAsync();

      expect(bot.api.sendMessage).not.toHaveBeenCalled();
      await plugin.stop();
    });

    it('converts markdown to Telegram HTML', async () => {
      const { plugin, bot } = makePlugin();
      await plugin.start(bus);
      await bot_trigger(plugin, 'message:text', makeTextCtx());

      const sendEvent = new MessageSendEvent(
        'telegram',
        ALLOWED_USER.toString(),
        '**bold** and `code`',
        undefined,
        undefined,
        'test',
      );
      await bus.emit(sendEvent);
      await vi.runAllTimersAsync();

      const [, text] = bot.api.sendMessage.mock.calls[bot.api.sendMessage.mock.calls.length - 1] as [
        number,
        string,
        unknown,
      ];
      expect(text).toBe('<b>bold</b> and <code>code</code>');
      await plugin.stop();
    });

    it('splits long messages into multiple sendMessage calls', async () => {
      const { plugin, bot } = makePlugin();
      await plugin.start(bus);
      await bot_trigger(plugin, 'message:text', makeTextCtx());

      // Generate content just over 4096 chars (two equal-length lines)
      const line = 'a'.repeat(2049);
      const content = `${line}\n${line}`;

      const sendEvent = new MessageSendEvent(
        'telegram',
        ALLOWED_USER.toString(),
        content,
        undefined,
        undefined,
        'test',
      );
      await bus.emit(sendEvent);
      await vi.runAllTimersAsync();

      // First call is the inbound echo (from the text trigger), remaining from send
      const sendCalls = bot.api.sendMessage.mock.calls;
      expect(sendCalls.length).toBeGreaterThanOrEqual(2);
      await plugin.stop();
    });

    it('adds reply_parameters when replyToMessageId is set', async () => {
      const { plugin, bot } = makePlugin();
      await plugin.start(bus);
      await bot_trigger(plugin, 'message:text', makeTextCtx());

      const sendEvent = Object.assign(
        new MessageSendEvent(
          'telegram',
          ALLOWED_USER.toString(),
          'reply',
          undefined,
          undefined,
          'test',
        ),
        { replyToMessageId: 99 },
      );
      await bus.emit(sendEvent);
      await vi.runAllTimersAsync();

      const calls = bot.api.sendMessage.mock.calls;
      const lastOther = calls[calls.length - 1]?.[2] as Record<string, unknown>;
      expect(lastOther?.['reply_parameters']).toEqual({ message_id: 99 });
      await plugin.stop();
    });

    it('renders inline buttons as InlineKeyboard (reply_markup present)', async () => {
      const { plugin, bot } = makePlugin();
      await plugin.start(bus);
      await bot_trigger(plugin, 'message:text', makeTextCtx());

      const sendEvent = Object.assign(
        new MessageSendEvent(
          'telegram',
          ALLOWED_USER.toString(),
          'choose:',
          undefined,
          undefined,
          'test',
        ),
        {
          buttons: [
            [
              { text: 'Yes', callbackData: 'yes' },
              { text: 'No', callbackData: 'no' },
            ],
          ],
        },
      );
      await bus.emit(sendEvent);
      await vi.runAllTimersAsync();

      const calls = bot.api.sendMessage.mock.calls;
      const lastOther = calls[calls.length - 1]?.[2] as Record<string, unknown>;
      // InlineKeyboard instance should be present as reply_markup
      expect(lastOther?.['reply_markup']).toBeDefined();
      await plugin.stop();
    });
  });

  // ── Streaming ─────────────────────────────────────────────────────────────

  describe('streaming (InferenceChunkEvent)', () => {
    it('sends a placeholder message on the first chunk', async () => {
      const { plugin, bot } = makePlugin({ streamDebounceMs: 50 });
      await plugin.start(bus);
      await bot_trigger(plugin, 'message:text', makeTextCtx());

      const chunkEvent = new InferenceChunkEvent(
        `telegram:${ALLOWED_USER}`,
        'Hello',
        'inference',
      );
      await bus.emit(chunkEvent);
      await vi.runAllTimersAsync();

      // A placeholder should have been sent
      expect(bot.api.sendMessage).toHaveBeenCalledWith(CHAT_ID, '…');
      await plugin.stop();
    });

    it('accumulates chunks and debounces editMessageText', async () => {
      const { plugin, bot } = makePlugin({ streamDebounceMs: 50 });
      await plugin.start(bus);
      await bot_trigger(plugin, 'message:text', makeTextCtx());

      const sessionKey = `telegram:${ALLOWED_USER}`;

      await bus.emit(new InferenceChunkEvent(sessionKey, 'Hello', 'inference'));
      // Run timers to send the placeholder
      await vi.runAllTimersAsync();

      // Second chunk — debounce timer resets
      await bus.emit(new InferenceChunkEvent(sessionKey, ' world', 'inference'));
      await vi.runAllTimersAsync();

      // editMessageText should have been called at least once with accumulated text
      expect(bot.api.editMessageText).toHaveBeenCalled();
      const [chatId, , text] = bot.api.editMessageText.mock.calls[0] as [
        number,
        number,
        string,
        unknown,
      ];
      expect(chatId).toBe(CHAT_ID);
      expect(text).toContain('Hello');
      await plugin.stop();
    });

    it('finalizes the stream on MessageSendEvent (edits the placeholder)', async () => {
      const { plugin, bot } = makePlugin({ streamDebounceMs: 50 });
      await plugin.start(bus);
      await bot_trigger(plugin, 'message:text', makeTextCtx());

      const sessionKey = `telegram:${ALLOWED_USER}`;

      // Start streaming
      await bus.emit(new InferenceChunkEvent(sessionKey, 'Partial', 'inference'));
      await vi.runAllTimersAsync();

      // Final message send — should edit the placeholder, not send a new message
      const countBefore = bot.api.sendMessage.mock.calls.length;
      const finalEvent = new MessageSendEvent(
        'telegram',
        ALLOWED_USER.toString(),
        'Partial text complete',
        undefined,
        undefined,
        'inference',
      );
      await bus.emit(finalEvent);
      await vi.runAllTimersAsync();

      // No additional sendMessage calls (only edit)
      expect(bot.api.sendMessage.mock.calls.length).toBe(countBefore);
      expect(bot.api.editMessageText).toHaveBeenCalledWith(
        CHAT_ID,
        expect.any(Number),
        'Partial text complete',
        expect.objectContaining({ parse_mode: 'HTML' }),
      );
      await plugin.stop();
    });
  });

  // ── Reactions ─────────────────────────────────────────────────────────────

  describe('react()', () => {
    it('calls setMessageReaction with the correct args', async () => {
      const { plugin, bot } = makePlugin();
      await plugin.start(bus);

      await plugin.react(CHAT_ID, 42, '👍');

      expect(bot.api.setMessageReaction).toHaveBeenCalledWith(
        CHAT_ID,
        42,
        [{ type: 'emoji', emoji: '👍' }],
      );
      await plugin.stop();
    });

    it('logs an error if react() is called before start()', async () => {
      const { plugin } = makePlugin();
      const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
      await plugin.react(CHAT_ID, 42, '👍');
      expect(errSpy).toHaveBeenCalled();
      errSpy.mockRestore();
    });
  });

  // ── Callback queries (inline buttons) ─────────────────────────────────────

  describe('callback queries', () => {
    it('emits MessageReceivedEvent with callbackData as content', async () => {
      const { plugin } = makePlugin();
      await plugin.start(bus);

      const received: MessageReceivedEvent[] = [];
      bus.subscribe(MessageReceivedEvent, (e) => { received.push(e); });

      const callbackCtx = {
        from: { id: ALLOWED_USER },
        callbackQuery: {
          data: 'yes',
          message: {
            chat: { id: CHAT_ID },
            message_id: 55,
          },
        },
        answerCallbackQuery: vi.fn().mockResolvedValue(undefined),
      };

      await bot_trigger(plugin, 'callback_query:data', callbackCtx);

      expect(received).toHaveLength(1);
      expect(received[0]?.content).toBe('yes');
      expect(received[0]?.userId).toBe(ALLOWED_USER.toString());
      await plugin.stop();
    });

    it('drops callback queries from unauthorized users', async () => {
      const { plugin } = makePlugin();
      await plugin.start(bus);

      const received: MessageReceivedEvent[] = [];
      bus.subscribe(MessageReceivedEvent, (e) => { received.push(e); });

      await bot_trigger(plugin, 'callback_query:data', {
        from: { id: BLOCKED_USER },
        callbackQuery: { data: 'hack', message: { chat: { id: 0 }, message_id: 1 } },
        answerCallbackQuery: vi.fn(),
      });

      expect(received).toHaveLength(0);
      await plugin.stop();
    });
  });
});

// ─── Helper: trigger a registered bot handler ─────────────────────────────────

/**
 * Calls the grammY filter handler that was registered via bot.on(filter, …).
 * Works because our mock stores handlers in _handlers by filter string.
 */
async function bot_trigger(
  plugin: TelegramChannelPlugin,
  filter: string,
  ctx: unknown,
): Promise<void> {
  // Access the private bot via the BotLike interface on the plugin
  // The plugin exposes its bot via the botFactory, not directly.
  // We reach it by triggering the handler through the stored reference.
  // Since plugin stores bot privately, we use the bot mock that was passed in.
  // The mock bot captures handlers in its _handlers map — call directly:
  const anyPlugin = plugin as unknown as { bot: MockBot | null };
  const bot = anyPlugin.bot;
  if (!bot) throw new Error('plugin not started');
  await bot._trigger(filter, ctx);
}
