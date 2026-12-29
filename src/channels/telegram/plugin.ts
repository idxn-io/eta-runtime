/**
 * src/channels/telegram/plugin.ts
 *
 * Telegram channel plugin for Eta.
 *
 * Uses grammY (https://grammy.dev) for the Bot API — long polling only.
 * No webhooks, no web servers; works behind NAT and firewalls.
 *
 * Message flow (inbound):
 *   Telegram update → grammY handler → allowlist check → media download
 *   → MessageReceivedEvent → event bus → agent runtime
 *
 * Message flow (outbound):
 *   event bus → MessageSendEvent → handleSend → format HTML
 *   → bot.api.sendMessage (with optional InlineKeyboard)
 *
 * Streaming (edit-based):
 *   InferenceChunkEvent → accumulate delta → debounced editMessageText
 *   On final MessageSendEvent → cancel timer → editMessageText with complete text
 *
 * Auth: user ID allowlist. Messages from unlisted IDs are silently dropped.
 *
 * Dependency rule: imports only from core/ and sibling files.
 * Must NOT import from providers/, sessions/, or tools/.
 */

import { Bot, InlineKeyboard } from 'grammy';
import type { Context, Filter } from 'grammy';
import type { EventBus, Unsubscribe } from '../../core/event-bus.js';
import {
  MessageReceivedEvent,
  MessageSendEvent,
  InferenceChunkEvent,
  InferenceCancelledEvent,
  ToolCallEvent,
  ToolResultEvent,
} from '../../core/event-types.js';
import { PesCallbackEvent, type MediaAttachment } from '../../core/event-types.js';
import type { ChannelActions, ChannelCapabilities, ChannelPlugin } from '../types.js';
import { TelegramActions } from './actions.js';
import { markdownToTelegramHtml, splitMessage } from './formatter.js';
import { SessionStateStore } from '../../sessions/session-state.js';
import type { ToolProgressEntry, ToolProgressSegment } from '../../sessions/session-state.js';

// ─── Config ───────────────────────────────────────────────────────────────────

export interface TelegramChannelConfig {
  /** Bot token from @BotFather */
  token: string;

  /**
   * Telegram user IDs allowed to interact with this bot.
   * Any message from an ID not in this list is silently dropped.
   */
  allowlist: readonly number[];

  /**
   * Debounce interval (ms) between streaming edits.
   * Default: 500. Lower = more responsive, higher = fewer API calls.
   * Telegram's edit rate limit is ~20 edits/min per chat.
   */
  streamDebounceMs?: number;

  /** Send "typing..." indicators while processing. Default: true. */
  typingIndicator?: boolean;
}

// ─── Telegram-specific send extras ───────────────────────────────────────────

/**
 * Optional Telegram-specific fields that callers may attach to a
 * MessageSendEvent before emitting it on the bus.
 *
 * The base MessageSendEvent is defined in core/ and has no platform-specific
 * fields. Rather than modifying core types, we use an intersection type with
 * an `as` cast at the point of consumption. This is a deliberate trade-off:
 * the plugin owns the contract for its own extras; nothing else needs to know.
 */
interface TelegramSendExtras {
  /** Explicit chatId override. Falls back to the userId→chatId lookup map. */
  readonly chatId?: number;
  /** Inline keyboard layout — rows of {text, callbackData} button descriptors */
  readonly buttons?: ReadonlyArray<ReadonlyArray<{ text: string; callbackData: string }>>;
  /** Telegram message ID to reply to (triggers the reply bubble in the UI) */
  readonly replyToMessageId?: number;
}

type TelegramMessageSendEvent = MessageSendEvent & TelegramSendExtras;

// ─── Internal streaming state ─────────────────────────────────────────────────
// StreamState, ToolProgressState, and ToolProgressEntry are now defined in
// sessions/session-state.ts as TelegramStreamComponent, TelegramToolProgressComponent,
// and ToolProgressEntry respectively.

// ─── Bot abstraction (enables injection in tests) ─────────────────────────────

/**
 * Minimal interface for the grammY Bot that the plugin needs.
 * Using this interface rather than `Bot` directly lets tests inject a mock
 * without going through vi.mock module-level hoisting.
 */
export interface BotLike {
  api: {
    sendMessage(
      chatId: number,
      text: string,
      other?: Record<string, unknown>,
    ): Promise<{ message_id: number }>;
    editMessageText(
      chatId: number,
      messageId: number,
      text: string,
      other?: Record<string, unknown>,
    ): Promise<unknown>;
    setMessageReaction(
      chatId: number,
      messageId: number,
      reaction: Array<{ type: 'emoji'; emoji: string }>,
    ): Promise<unknown>;
    deleteMessage(chatId: number, messageId: number): Promise<unknown>;
    getFile(fileId: string): Promise<{ file_path?: string }>;
    sendChatAction(chatId: number, action: string): Promise<unknown>;
    sendVoice(
      chatId: number,
      voice: unknown,
      other?: Record<string, unknown>,
    ): Promise<{ message_id: number }>;
    sendAudio(
      chatId: number,
      audio: unknown,
      other?: Record<string, unknown>,
    ): Promise<{ message_id: number }>;
    sendDocument(
      chatId: number,
      document: unknown,
      other?: Record<string, unknown>,
    ): Promise<{ message_id: number }>;
    sendPhoto(
      chatId: number,
      photo: unknown,
      other?: Record<string, unknown>,
    ): Promise<{ message_id: number }>;
  };
  /** Register a typed message handler */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  on(filter: string, handler: (ctx: any) => Promise<void>): void;
  /** Start long polling — resolves only when stopped */
  start(): Promise<void>;
  /** Stop long polling */
  stop(): Promise<void>;
  /** True if polling is active */
  isRunning(): boolean;
}

// ─── API transformer: respect 429 retry_after + retry transient 5xx ──────────

/**
 * grammY API transformer that respects Telegram's rate-limit responses.
 *
 * - 429 Too Many Requests: waits `parameters.retry_after` seconds (as told by
 *   Telegram) and retries. Ignoring these escalates to hard blocks at the API
 *   firewall level (502s on subsequent calls).
 * - 5xx (Bad Gateway / Internal): transient — retry with short fixed backoff.
 *
 * Caps: max 3 retries per call, max 60s wait per retry (a retry_after larger
 * than that means we should drop the edit, not stall the pipeline).
 */
function createRetryTransformer(maxRetries = 3, maxWaitSeconds = 60) {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return async (prev: any, method: string, payload: any, signal: any): Promise<any> => {
    let attempt = 0;
    // eslint-disable-next-line no-constant-condition
    while (true) {
      const res = await prev(method, payload, signal);
      if (res.ok) return res;

      const code = res.error_code as number | undefined;
      const retryAfter = res.parameters?.retry_after as number | undefined;

      // 429 with retry_after — Telegram told us exactly how long to wait
      if (code === 429 && typeof retryAfter === 'number' && attempt < maxRetries) {
        if (retryAfter > maxWaitSeconds) {
          console.warn(`[telegram] 429 on ${method}: retry_after=${retryAfter}s exceeds cap (${maxWaitSeconds}s) — giving up`);
          return res;
        }
        attempt++;
        console.warn(`[telegram] 429 on ${method}: waiting ${retryAfter}s (attempt ${attempt}/${maxRetries})`);
        await new Promise((r) => setTimeout(r, retryAfter * 1000));
        continue;
      }

      // Transient server errors — short fixed backoff
      if (code !== undefined && code >= 500 && attempt < maxRetries) {
        attempt++;
        const delay = 1000 * attempt;
        console.warn(`[telegram] ${code} on ${method}: retrying in ${delay}ms (attempt ${attempt}/${maxRetries})`);
        await new Promise((r) => setTimeout(r, delay));
        continue;
      }

      return res;
    }
  };
}

// ─── TelegramChannelPlugin ────────────────────────────────────────────────────

export class TelegramChannelPlugin implements ChannelPlugin {
  readonly id = 'telegram' as const;

  private readonly config: TelegramChannelConfig;
  private readonly debounceMs: number;

  /**
   * The grammY Bot instance (or an injected mock).
   * Null until start() is called, null again after stop().
   */
  private bot: BotLike | null = null;

  /** Optional factory for injecting a test double. When undefined, creates a real Bot. */
  private readonly botFactory: ((token: string) => BotLike) | undefined;

  /** Event bus reference — set in start(), cleared in stop() */
  private bus: EventBus | null = null;

  /** Unsubscribe callbacks for bus subscriptions registered in start() */
  private unsubs: Unsubscribe[] = [];

  /**
   * ECS-style session state store — shared with AgentRuntime.
   * All per-session state (streams, tool progress, typing, chatId mapping)
   * lives here instead of in private Maps.
   * Optional for backward compat (tests that don't inject one get a local instance).
   */
  private readonly sessionState: SessionStateStore;

  // activeStreams, activeToolProgress, and typingTimers are now managed by
  // sessionState (SessionStateStore). See TelegramStreamComponent,
  // TelegramToolProgressComponent, and TelegramTypingComponent.



  /**
   * Proactive actions interface — created in start() once the bot is ready.
   * Exposed via the `actions` getter for the message tool.
   */
  private telegramActions: TelegramActions | null = null;

  /**
   * @param config   Plugin configuration
   * @param botFactory  Optional factory — pass a mock in tests instead of a
   *                    real grammY Bot. When omitted, `new Bot(token)` is used.
   * @param sessionState  Optional shared session state store. When provided,
   *                      the plugin uses it for all per-session state instead of
   *                      private Maps. Pass the same instance as AgentRuntime.
   */
  constructor(
    config: TelegramChannelConfig,
    botFactory?: (token: string) => BotLike,
    sessionState?: SessionStateStore,
  ) {
    this.config = config;
    this.debounceMs = config.streamDebounceMs ?? 500;
    this.botFactory = botFactory;
    this.sessionState = sessionState ?? new SessionStateStore();
  }

  // ─── Lifecycle ───────────────────────────────────────────────────────────

  async start(bus: EventBus): Promise<void> {
    this.bus = bus;

    // Create the bot (or use the injected factory)
    if (this.botFactory) {
      this.bot = this.botFactory(this.config.token);
    } else {
      const realBot = new Bot(this.config.token);
      // Respect 429 retry_after and retry transient 5xx — ignoring Telegram's
      // rate-limit hints escalates to hard blocks (502s) at their API firewall.
      realBot.api.config.use(createRetryTransformer());
      this.bot = realBot as unknown as BotLike;
    }

    // Create proactive actions interface — available immediately after start()
    this.telegramActions = new TelegramActions(this.bot);

    // Register inbound handlers BEFORE starting polling so no updates are lost
    this.registerBotHandlers();

    // Subscribe to outbound events on the bus
    const unsubSend = bus.subscribe(MessageSendEvent, (event) => {
      void this.handleSend(event);
    });
    const unsubChunk = bus.subscribe(InferenceChunkEvent, (event) => {
      void this.handleChunk(event);
    });
    const unsubToolCall = bus.subscribe(ToolCallEvent, (event) => {
      void this.handleToolCall(event);
    });
    const unsubToolResult = bus.subscribe(ToolResultEvent, (event) => {
      void this.handleToolResult(event);
    });
    const unsubCancelled = bus.subscribe(InferenceCancelledEvent, (event) => {
      this.handleCancelled(event);
    });
    this.unsubs = [unsubSend, unsubChunk, unsubToolCall, unsubToolResult, unsubCancelled];

    // Start long polling with auto-restart on failure.
    // grammY's bot.start() resolves when bot.stop() is called.
    // If it rejects (network error, auth failure), we restart after a delay.
    this.startPollingWithRestart();
  }

  /**
   * Start long polling with exponential backoff restart on failure.
   * This is the stability core — the bot must survive network blips,
   * Telegram API outages, and transient errors without human intervention.
   */
  private startPollingWithRestart(): void {
    if (this.bot === null) return;

    const MIN_RESTART_DELAY = 5_000;
    const MAX_RESTART_DELAY = 300_000; // 5 minutes
    let restartDelay = MIN_RESTART_DELAY;

    const startPolling = (): void => {
      if (this.bot === null) return; // stopped

      this.bot.start().then(
        () => {
          // Normal stop (bot.stop() was called) — don't restart
          console.log('[telegram] polling stopped normally');
        },
        (err: unknown) => {
          if (this.bot === null) return; // stopped during error

          console.error(`[telegram] polling failed, restarting in ${Math.round(restartDelay / 1000)}s:`, err);

          setTimeout(() => {
            if (this.bot === null) return; // stopped during delay
            console.log('[telegram] restarting polling...');
            restartDelay = Math.min(restartDelay * 2, MAX_RESTART_DELAY);
            startPolling();
          }, restartDelay);
        },
      );

      // Reset backoff on successful connection (after a short warmup)
      setTimeout(() => {
        restartDelay = MIN_RESTART_DELAY;
      }, 30_000);
    };

    startPolling();
  }

  async stop(): Promise<void> {
    // Unsubscribe from bus first — no more events processed after this point
    for (const unsub of this.unsubs) unsub();
    this.unsubs = [];
    this.bus = null;

    // Clean up all session state (streams, tool progress, typing timers)
    for (const key of this.sessionState.keys()) {
      this.sessionState.cleanup(key);
    }

    if (this.bot !== null) {
      if (this.bot.isRunning()) {
        await this.bot.stop();
      }
      this.bot = null;
    }

    // Clear actions — bot is no longer available
    this.telegramActions = null;
  }

  // ─── Capabilities ────────────────────────────────────────────────────────

  capabilities(): ChannelCapabilities {
    return {
      reactions: true,
      inlineButtons: true,
      streaming: true,
      mediaTypes: ['audio', 'image', 'document'],
      formatting: 'html',
    };
  }

  // ─── Proactive actions ────────────────────────────────────────────────────

  /**
   * Returns the proactive actions interface after start() has been called,
   * or null if the plugin hasn't started yet.
   *
   * The message tool uses this to send, react, reply, edit, and delete messages
   * without importing telegram code directly.
   */
  get actions(): ChannelActions | null {
    return this.telegramActions;
  }

  // ─── Bot handler registration ─────────────────────────────────────────────

  private registerBotHandlers(): void {
    if (this.bot === null) return;

    // Text messages
    this.bot.on('message:text', (ctx: Filter<Context, 'message:text'>) => {
      return this.handleTextMessage(ctx);
    });

    // Voice notes
    this.bot.on('message:voice', (ctx: Filter<Context, 'message:voice'>) => {
      return this.handleVoiceMessage(ctx);
    });

    // Photos (album or single)
    this.bot.on('message:photo', (ctx: Filter<Context, 'message:photo'>) => {
      return this.handlePhotoMessage(ctx);
    });

    // Documents (generic files)
    this.bot.on('message:document', (ctx: Filter<Context, 'message:document'>) => {
      return this.handleDocumentMessage(ctx);
    });

    // Inline keyboard button presses
    this.bot.on('callback_query:data', (ctx: Filter<Context, 'callback_query:data'>) => {
      return this.handleCallbackQuery(ctx);
    });
  }

  // ─── Inbound handlers ────────────────────────────────────────────────────

  /** Telegram group/supergroup chat IDs are negative */
  private isGroupChat(chatId: number): boolean {
    return chatId < 0;
  }

  /** Bot's own user ID, populated on first inbound message */
  private botUserId: number | null = null;
  /** Bot's own username (without @), populated on first inbound message */
  private botUsername: string | null = null;

  /**
   * Consecutive bot-to-bot @mention turns per group chat.
   * Tracks how many times bots have @mentioned this bot in a row without
   * a human message intervening. After MAX_BOT_TURNS consecutive bot triggers,
   * further bot @mentions are forced passive to prevent infinite loops.
   * Human messages reset the counter.
   */
  private consecutiveBotTurns = new Map<number, number>();
  private static readonly MAX_BOT_TURNS = 8;

  /**
   * Check if a message @mentions or replies to this bot.
   * Used to decide if a bot message in a group should trigger inference.
   */
  private messageTargetsSelf(ctx: { message?: { reply_to_message?: { from?: { id?: number } }; text?: string; caption?: string; entities?: Array<{ type: string; offset?: number; length?: number; user?: { id?: number } }> }; from?: { id?: number } }): boolean {
    const msg = ctx.message;
    if (!msg) return false;

    // Cache bot ID and username from the bot info (grammY populates ctx.me)
    if ((this.botUserId === null || this.botUsername === null) && this.bot !== null) {
      try {
        // grammY Bot has a `botInfo` property after init
        const info = (this.bot as unknown as { botInfo?: { id: number; username?: string } }).botInfo;
        if (info?.id) this.botUserId = info.id;
        if (info?.username) this.botUsername = info.username.toLowerCase();
      } catch {
        // Not available yet
      }
    }

    // Check reply-to: is the replied message from this bot?
    if (this.botUserId !== null && msg.reply_to_message?.from?.id === this.botUserId) {
      return true;
    }

    // Check @mentions in entities
    if (msg.entities) {
      const text = msg.text ?? msg.caption ?? '';
      for (const entity of msg.entities) {
        if (entity.type === 'mention') {
          // For @username mentions, entity.user is NOT populated.
          // Extract the username from the message text instead.
          if (typeof entity.offset === 'number' && typeof entity.length === 'number') {
            const mentionText = text.slice(entity.offset, entity.offset + entity.length).toLowerCase();
            // mentionText includes the '@', e.g. '@microorch_spiralbot'
            if (this.botUsername && mentionText === `@${this.botUsername}`) {
              return true;
            }
          }
          // Fallback: check entity.user.id if populated (shouldn't be for 'mention' type, but just in case)
          if (this.botUserId !== null && entity.user?.id === this.botUserId) {
            return true;
          }
        }
        // text_mention is for users without usernames — these DO have entity.user
        if (entity.type === 'text_mention' && this.botUserId !== null && entity.user?.id === this.botUserId) {
          return true;
        }
      }
    }

    // Text fallback: bot-sent messages may not have mention entities even when
    // they contain @username text. Check for @botUsername as plain text.
    if (this.botUsername) {
      const text = (msg.text ?? msg.caption ?? '').toLowerCase();
      if (text.includes(`@${this.botUsername}`)) {
        return true;
      }
    }

    return false;
  }

  /**
   * Check if a message contains any @mention entities (not just ones targeting this bot).
   * Used to determine if a group message with mentions but NOT targeting this bot should be passive.
   */
  private messageHasMentions(ctx: { message?: { text?: string; caption?: string; entities?: Array<{ type: string }> } }): boolean {
    const msg = ctx.message;
    if (!msg) return false;
    if (msg.entities) {
      for (const entity of msg.entities) {
        if (entity.type === 'mention' || entity.type === 'text_mention') {
          return true;
        }
      }
    }
    return false;
  }

  private isAllowed(userId: number, chatId?: number): boolean {
    const allowed = this.config.allowlist.includes(userId);
    if (!allowed) {
      console.log(
        `[telegram] dropped message from non-allowlisted user=${userId}` +
        (chatId !== undefined ? ` chat=${chatId}` : ''),
      );
    }
    return allowed;
  }

  private rememberUser(userId: number, chatId: number): void {
    // In group chats (negative chatId), don't overwrite the user's DM chatId.
    // The sessionState stores chatId per session key. For DMs, session key is
    // telegram:{userId}. For groups, session key is telegram:{chatId}.
    // We always set the chatId on the correct session key.
    if (chatId < 0) {
      // Group chat — store on the group session
      const groupKey = this.buildSessionKey(chatId);
      this.sessionState.setChatId(groupKey, chatId);
    } else {
      // DM — store on the user's DM session
      const dmKey = this.buildSessionKey(userId);
      this.sessionState.setChatId(dmKey, chatId);
    }
  }

  private buildSessionKey(userId: number): string {
    // Deterministic session key scopes this user's inference stream
    return `telegram:${userId}`;
  }

  /**
   * Resolve a full session key (main:telegram:X) to the local key (telegram:X)
   * used by this plugin's internal maps. Returns the input unchanged if it
   * already starts with "telegram:".
   */
  private toLocalSessionKey(sessionKey: string): string {
    const mainPrefix = 'main:';
    if (sessionKey.startsWith(mainPrefix)) {
      return sessionKey.slice(mainPrefix.length);
    }
    return sessionKey;
  }

  /** Active typing indicator timers per chatId */
  /**
   * Start sending "typing..." indicators to a chat.
   * Telegram's typing indicator expires after ~5s, so we re-send every 4s.
   * Automatically cleared when handleSend fires for the same chat.
   * Disabled when typingIndicator config is false (useful in tests with fake timers).
   *
   * Accepts sessionKey for state tracking, chatId for API calls.
   * Falls back to building sessionKey from chatId when not provided.
   */
  private startTyping(chatId: number, sessionKey?: string): void {
    if (this.config.typingIndicator === false) return;
    const key = sessionKey ?? this.buildSessionKey(chatId);
    // Don't stack timers for the same session
    this.stopTyping(chatId, key);

    if (this.bot === null) return;
    const bot = this.bot;

    // Send immediately
    void bot.api.sendChatAction(chatId, 'typing').catch(() => {});

    // Re-send every 4 seconds.
    const timer = setInterval(() => {
      void bot.api.sendChatAction(chatId, 'typing').catch(() => {});
    }, 4_000);

    // Don't let typing timers keep the process alive during shutdown
    if (typeof timer === 'object' && 'unref' in timer) {
      timer.unref();
    }

    this.sessionState.startTyping(key, chatId, timer);
  }

  private stopTyping(chatId: number, sessionKey?: string): void {
    const key = sessionKey ?? this.buildSessionKey(chatId);
    this.sessionState.stopTyping(key);
  }

  private emitReceived(
    userId: number,
    chatId: number,
    messageId: number,
    content: string,
    media?: MediaAttachment,
    replyTo?: string,
    options?: { isBot?: boolean; mentionsSelf?: boolean; hasMentions?: boolean; senderName?: string },
  ): void {
    if (this.bus === null) return;

    const isBot = options?.isBot ?? false;
    const mentionsSelf = options?.mentionsSelf ?? false;
    const hasMentions = options?.hasMentions ?? false;
    const senderName = options?.senderName;
    const isGroup = this.isGroupChat(chatId);

    // In group chats:
    // - Bot messages are passive UNLESS @mentioned/replied to
    // - Human messages with @mentions that DON'T target this bot are also passive
    //   (e.g. "@OtherBot do X" should not wake this bot)
    // - Human messages with no mentions wake all bots (normal group behavior)
    // - Bot-to-bot @mention loop breaker: after MAX_BOT_TURNS consecutive bot
    //   triggers without a human message, force passive to prevent runaway loops.
    let passive = isGroup && (
      (isBot && !mentionsSelf) ||
      (!isBot && hasMentions && !mentionsSelf)
    );

    // Bot-to-bot turn limiter for group chats
    if (isGroup) {
      if (!isBot) {
        // Human message — reset the bot turn counter
        this.consecutiveBotTurns.set(chatId, 0);
      } else if (!passive && mentionsSelf) {
        // Bot message that would trigger inference — check turn limit
        const turns = this.consecutiveBotTurns.get(chatId) ?? 0;
        if (turns >= TelegramChannelPlugin.MAX_BOT_TURNS) {
          console.log(
            `[telegram] bot-to-bot turn limit reached (${turns}/${TelegramChannelPlugin.MAX_BOT_TURNS}) ` +
            `in group ${chatId} — forcing passive to break potential loop`,
          );
          passive = true;
        } else {
          this.consecutiveBotTurns.set(chatId, turns + 1);
        }
      }
    }

    // In group chats, session key is scoped to the chat, not the user
    const sessionKey = isGroup
      ? `telegram:${chatId}`
      : this.buildSessionKey(userId);

    // Only show typing for active (non-passive) messages.
    // In group chats, defer typing until inference actually starts (first chunk)
    // so staggered group delays work visually — the bot that starts inference
    // first shows typing first.
    if (!passive && !isGroup) {
      this.startTyping(chatId, sessionKey);
    }

    // In group chats, prefix messages with sender name so the model and session
    // logs clearly show who said what (e.g. "[Maldaris] hey guys" or "[Sea] ...")
    const labeledContent = (isGroup && senderName)
      ? `[${senderName}] ${content}`
      : content;

    const event = new MessageReceivedEvent(
      'telegram',
      userId.toString(),
      labeledContent,
      media,
      replyTo,
      'telegram-plugin',
      sessionKey,
    );
    event.passive = passive;
    event.displayName = senderName;

    if (passive) {
      console.log(
        `[telegram] passive message from bot ${userId} in group ${chatId} — context only, no inference`,
      );
    }

    // Store Telegram-specific metadata on the event object for downstream
    // consumers that understand the telegram channel.
    // This is an escape hatch; the core event type has no metadata field.
    // We go through `unknown` to satisfy TypeScript's type-overlap check.
    (event as unknown as Record<string, unknown>)['metadata'] = {
      messageId,
      chatId,
    };
    void this.bus.emit(event);
  }

  private async handleTextMessage(ctx: Filter<Context, 'message:text'>): Promise<void> {
    const userId = ctx.from?.id;
    const chatId = ctx.chat.id;
    const isBot = ctx.from?.is_bot ?? false;
    const senderName = ctx.from?.first_name ?? ctx.from?.username;
    if (userId === undefined || !this.isAllowed(userId, chatId)) return;
    this.rememberUser(userId, chatId);

    const replyTo = ctx.message.reply_to_message?.message_id?.toString();

    // Check if this message @mentions or replies to this bot
    const mentionsSelf = this.messageTargetsSelf(ctx);

    this.emitReceived(
      userId,
      chatId,
      ctx.message.message_id,
      ctx.message.text,
      undefined,
      replyTo,
      { isBot, mentionsSelf, hasMentions: this.messageHasMentions(ctx), senderName },
    );
  }

  private async handleVoiceMessage(ctx: Filter<Context, 'message:voice'>): Promise<void> {
    const userId = ctx.from?.id;
    const chatId = ctx.chat.id;
    const isBot = ctx.from?.is_bot ?? false;
    const senderName = ctx.from?.first_name ?? ctx.from?.username;
    if (userId === undefined || !this.isAllowed(userId, chatId)) return;
    this.rememberUser(userId, chatId);
    const mentionsSelf = this.messageTargetsSelf(ctx);

    let media: MediaAttachment | undefined;
    try {
      media = await this.downloadFile(ctx.message.voice.file_id, 'audio/ogg');
    } catch (err) {
      console.error('[telegram] failed to download voice file:', err);
    }

    this.emitReceived(
      userId,
      chatId,
      ctx.message.message_id,
      ctx.message.caption ?? '',
      media,
      ctx.message.reply_to_message?.message_id?.toString(),
      { isBot, mentionsSelf, hasMentions: this.messageHasMentions(ctx), senderName },
    );
  }

  private async handlePhotoMessage(ctx: Filter<Context, 'message:photo'>): Promise<void> {
    const userId = ctx.from?.id;
    const chatId = ctx.chat.id;
    const isBot = ctx.from?.is_bot ?? false;
    const senderName = ctx.from?.first_name ?? ctx.from?.username;
    if (userId === undefined || !this.isAllowed(userId, chatId)) return;
    this.rememberUser(userId, chatId);
    const mentionsSelf = this.messageTargetsSelf(ctx);

    // Use the largest available photo size
    const photos = ctx.message.photo;
    const largest = photos[photos.length - 1];

    let media: MediaAttachment | undefined;
    if (largest) {
      try {
        media = await this.downloadFile(largest.file_id, 'image/jpeg');
      } catch (err) {
        console.error('[telegram] failed to download photo:', err);
      }
    }

    this.emitReceived(
      userId,
      chatId,
      ctx.message.message_id,
      ctx.message.caption ?? '',
      media,
      ctx.message.reply_to_message?.message_id?.toString(),
      { isBot, mentionsSelf, hasMentions: this.messageHasMentions(ctx), senderName },
    );
  }

  private async handleDocumentMessage(ctx: Filter<Context, 'message:document'>): Promise<void> {
    const userId = ctx.from?.id;
    const chatId = ctx.chat.id;
    const isBot = ctx.from?.is_bot ?? false;
    const senderName = ctx.from?.first_name ?? ctx.from?.username;
    if (userId === undefined || !this.isAllowed(userId, chatId)) return;
    this.rememberUser(userId, chatId);
    const mentionsSelf = this.messageTargetsSelf(ctx);

    const doc = ctx.message.document;
    const mimeType = doc.mime_type ?? 'application/octet-stream';

    let media: MediaAttachment | undefined;
    try {
      media = await this.downloadFile(doc.file_id, mimeType, doc.file_name);
    } catch (err) {
      console.error('[telegram] failed to download document:', err);
    }

    this.emitReceived(
      userId,
      chatId,
      ctx.message.message_id,
      ctx.message.caption ?? '',
      media,
      ctx.message.reply_to_message?.message_id?.toString(),
      { isBot, mentionsSelf, hasMentions: this.messageHasMentions(ctx), senderName },
    );
  }

  private async handleCallbackQuery(
    ctx: Filter<Context, 'callback_query:data'>,
  ): Promise<void> {
    const userId = ctx.from?.id;
    const chatId = ctx.callbackQuery.message?.chat.id;
    if (userId === undefined || !this.isAllowed(userId, chatId)) return;
    if (chatId === undefined) return;

    this.rememberUser(userId, chatId);

    const callbackData = ctx.callbackQuery.data;

    // PES (Privileged Execution Service) callbacks are handled out-of-band.
    // They must NOT enter the inference pipeline — they're IPC relay signals.
    if (callbackData.startsWith('pes_') && this.bus) {
      const [action, requestId] = callbackData.split(':');
      void this.bus.emit(new PesCallbackEvent(
        action.replace('pes_', ''), // 'approve' or 'deny'
        requestId,
        userId,
        chatId,
        ctx.callbackQuery.message?.message_id,
      ));
      await ctx.answerCallbackQuery(action === 'pes_approve' ? 'Approved — enter TOTP' : 'Denied');
      return;
    }

    // Emit the callback data as a text message event
    this.emitReceived(
      userId,
      chatId,
      ctx.callbackQuery.message?.message_id ?? 0,
      callbackData,
    );

    // Acknowledge the callback so Telegram removes the loading indicator
    await ctx.answerCallbackQuery();
  }

  // ─── File download ───────────────────────────────────────────────────────

  private async downloadFile(
    fileId: string,
    mimeType: string,
    filename?: string,
  ): Promise<MediaAttachment> {
    if (this.bot === null) throw new Error('bot not started');

    const fileInfo = await this.bot.api.getFile(fileId);
    if (!fileInfo.file_path) throw new Error(`no file_path for fileId ${fileId}`);

    // Extract the token from config for the download URL
    const url = `https://api.telegram.org/file/bot${this.config.token}/${fileInfo.file_path}`;
    const resp = await fetch(url);
    if (!resp.ok) throw new Error(`download failed: HTTP ${resp.status}`);

    const data = Buffer.from(await resp.arrayBuffer());
    return { type: mimeType, data, filename, fileId };
  }

  // ─── Outbound: MessageSendEvent ───────────────────────────────────────────

  /**
   * Deliver an outbound message to a Telegram user.
   *
   * Checks event.channel === 'telegram' (or empty string for broadcast).
   * Resolves chatId from sessionState, or uses event.chatId override.
   * Formats content as HTML, splits at 4096 chars, sends via Bot API.
   */
  async handleSend(event: MessageSendEvent): Promise<void> {
    if (event.channel !== 'telegram' && event.channel !== '') {
      console.log(`[telegram] handleSend: skipping event for channel '${event.channel}'`);
      return;
    }
    if (this.bot === null) {
      console.error('[telegram] handleSend: bot is null — cannot send');
      return;
    }

    const tgEvent = event as TelegramMessageSendEvent;

    // Resolve chatId — explicit override wins, then session key lookup,
    // then parse userId as fallback
    let chatId: number;
    if (tgEvent.chatId !== undefined) {
      chatId = tgEvent.chatId;
    } else if (event.sessionKey) {
      // Group sessions have chat ID in the session key: main:telegram:-100XXXXX
      const resolved = this.resolveChatIdFromSession(
        this.toLocalSessionKey(event.sessionKey),
      );
      chatId = resolved ?? parseInt(event.userId, 10);
    } else {
      // No session key — resolve from user's DM session or parse directly
      const dmKey = this.buildSessionKey(parseInt(event.userId, 10) || 0);
      chatId = this.sessionState.getChatId(dmKey) ?? parseInt(event.userId, 10);
    }

    if (isNaN(chatId)) {
      console.error('[telegram] cannot resolve chatId for userId:', event.userId);
      return;
    }

    // Resolve session key for state lookups
    const sessionKey = event.sessionKey
      ? this.toLocalSessionKey(event.sessionKey)
      : this.buildSessionKey(parseInt(event.userId, 10) || 0);

    // Stop typing indicator — we're about to send the actual response
    this.stopTyping(chatId, sessionKey);

    // If there's an active stream for this session, finalize it instead of
    // sending a fresh message — edit the placeholder with the complete text.
    // Use the event's session key (normalized) — NOT buildSessionKey(userId),
    // because in group chats the session key is the group ID (telegram:-100XXX)
    // while userId is the human who triggered inference.
    const stream = this.sessionState.getStream(sessionKey);

    // Slash command responses (from command-router) should always send fresh —
    // never try to edit a stream or tool progress placeholder.
    const isSlashCommand = event.source === 'command-router';

    // message-tool events: the tool emits on the bus so we handle the actual send.
    // For 'reply' and 'sendFile' actions the tool already called channelActions directly,
    // so skip to avoid double-send. For 'send' actions, send fresh (no stream).
    if (event.source === 'message-tool') {
      if ((tgEvent as any).alreadySent) {
        // Already sent by channelActions — event is for relay/mesh only, skip
        return;
      }
      // Map message-tool ad-hoc properties to TelegramSendExtras
      const toolEvt = event as any;
      if (toolEvt.replyTo) {
        (tgEvent as any).replyToMessageId = parseInt(toolEvt.replyTo, 10);
      }
      if (toolEvt.buttons) {
        (tgEvent as any).buttons = toolEvt.buttons;
      }
      // Fresh send via message tool — bypass stream logic entirely
      await this.sendNewMessage(chatId, event.content, tgEvent);
      return;
    }

    if (!isSlashCommand && stream !== null && stream !== undefined && stream.chatId === chatId) {
      // Cancel pending debounce
      if (stream.timer !== null) {
        clearTimeout(stream.timer);
        stream.timer = null;
      }
      this.sessionState.clearStream(sessionKey);

      // If the placeholder never landed (messageId still 0), send fresh
      if (stream.messageId === 0) {
        await this.sendNewMessage(chatId, event.content, tgEvent);
        return;
      }

      // Edit the placeholder with the final formatted content
      const html = markdownToTelegramHtml(event.content);
      try {
        await this.bot.api.editMessageText(chatId, stream.messageId, html, {
          parse_mode: 'HTML',
        });
      } catch (err) {
        if (this.isHtmlParseError(err)) {
          // Fallback: edit with raw text
          console.warn('[telegram] HTML parse failed (finalizing stream), retrying as plaintext');
          try {
            await this.bot.api.editMessageText(chatId, stream.messageId, event.content);
          } catch {
            // Edit completely failed — delete the stale placeholder before sending fresh
            void this.bot.api.deleteMessage(chatId, stream.messageId).catch(() => {});
            await this.sendNewMessage(chatId, event.content, tgEvent);
          }
        } else {
          // Edit failed (content too long, message deleted, etc.) — clean up the
          // stale placeholder so we don't end up with two copies of the response.
          console.error('[telegram] editMessageText failed (finalizing stream):', err);
          void this.bot.api.deleteMessage(chatId, stream.messageId).catch(() => {});
          await this.sendNewMessage(chatId, event.content, tgEvent);
        }
      }
      return;
    }

    // If there's an active tool progress message, clean it up and send the
    // response as a NEW message. The progress indicator is scaffolding — it
    // shouldn't become the response (editing replaces tool status with prose,
    // losing the progress indicators and causing confusion if the edit fails).
    const toolProgress = this.sessionState.getToolProgress(sessionKey);
    if (!isSlashCommand && toolProgress !== null && toolProgress !== undefined && toolProgress.chatId === chatId) {
      if (toolProgress.timer !== null) {
        clearTimeout(toolProgress.timer);
        toolProgress.timer = null;
      }
      this.sessionState.clearToolProgress(sessionKey);

      // Delete all progress messages (best-effort — don't block on failure)
      for (const msgId of toolProgress.messageIds) {
        if (msgId > 0) {
          void this.bot.api.deleteMessage(chatId, msgId).catch(() => {});
        }
      }

      // Send the actual response as a fresh message
      await this.sendNewMessage(chatId, event.content, tgEvent);
      return;
    }


    await this.sendNewMessage(chatId, event.content, tgEvent);
  }

  private async sendNewMessage(
    chatId: number,
    content: string,
    tgEvent: TelegramMessageSendEvent,
  ): Promise<void> {
    if (this.bot === null) return;

    const html = markdownToTelegramHtml(content);
    const chunks = splitMessage(html);

    for (let i = 0; i < chunks.length; i++) {
      const isLast = i === chunks.length - 1;
      const other: Record<string, unknown> = { parse_mode: 'HTML' };

      if (tgEvent.replyToMessageId !== undefined && i === 0) {
        other['reply_parameters'] = { message_id: tgEvent.replyToMessageId };
      }

      if (isLast && tgEvent.buttons !== undefined && tgEvent.buttons.length > 0) {
        const kb = new InlineKeyboard();
        for (const row of tgEvent.buttons) {
          for (const btn of row) {
            kb.text(btn.text, btn.callbackData);
          }
          kb.row();
        }
        other['reply_markup'] = kb;
      }

      try {
        await this.bot.api.sendMessage(chatId, chunks[i] ?? '', other);
      } catch (err) {
        // If HTML parsing failed, retry without formatting (plaintext fallback)
        if (this.isHtmlParseError(err)) {
          console.warn(`[telegram] HTML parse failed (chunk ${i + 1}/${chunks.length}), retrying as plaintext`);
          const plainOther = { ...other };
          delete plainOther['parse_mode'];
          try {
            // Send the original markdown content for this chunk instead of broken HTML
            const plainChunks = splitMessage(content);
            await this.bot.api.sendMessage(chatId, plainChunks[i] ?? chunks[i] ?? '', plainOther);
          } catch (retryErr) {
            console.error(`[telegram] plaintext fallback also failed (chunk ${i + 1}/${chunks.length}):`, retryErr);
          }
        } else {
          console.error(`[telegram] sendMessage failed (chunk ${i + 1}/${chunks.length}):`, err);
        }
      }
    }
  }

  // ─── Streaming (InferenceChunkEvent) ─────────────────────────────────────

  private async handleChunk(event: InferenceChunkEvent): Promise<void> {
    if (this.bot === null) return;

    const rawKey = event.sessionKey;
    if (!rawKey) return;

    // Normalize to local key for internal map lookups
    const sessionKey = this.toLocalSessionKey(rawKey);

    // Derive chatId from the session key (format: "telegram:<userId>")
    const chatId = this.resolveChatIdFromSession(sessionKey);
    if (chatId === null) return;

    // Don't start streaming if we already have tool progress — the tool
    // progress message will be used for the final response instead
    if (this.sessionState.hasToolProgress(sessionKey)) return;

    // For group chats, typing was deferred from message receipt —
    // start it now that inference is actually producing output.
    if (chatId < 0 && !this.sessionState.isTyping(sessionKey)) {
      this.startTyping(chatId, sessionKey);
    }

    let state = this.sessionState.getStream(sessionKey);

    if (state === undefined) {
      // First chunk — create state immediately with messageId=0 (sentinel)
      // so subsequent chunks accumulate instead of sending more placeholders
      state = this.sessionState.startStream(sessionKey, chatId, event.delta);

      // Send the placeholder — update messageId when it resolves
      try {
        const sent = await this.bot.api.sendMessage(chatId, '…');
        state.messageId = sent.message_id;
        // Flush any chunks that accumulated while we were awaiting
        this.scheduleStreamEdit(sessionKey);
      } catch (err) {
        console.error('[telegram] failed to send streaming placeholder:', err);
        this.sessionState.clearStream(sessionKey);
      }
      return;
    }

    // Subsequent chunks — just accumulate
    state.accumulated += event.delta;

    // Only schedule edits if the placeholder has landed (messageId > 0)
    if (state.messageId > 0) {
      this.scheduleStreamEdit(sessionKey);
    }
  }

  private scheduleStreamEdit(sessionKey: string): void {
    const state = this.sessionState.getStream(sessionKey);
    if (state === undefined) return;
    if (state.timer !== null) clearTimeout(state.timer);
    state.timer = setTimeout(() => {
      void this.flushStreamEdit(sessionKey);
    }, this.debounceMs);
  }

  private async flushStreamEdit(sessionKey: string): Promise<void> {
    if (this.bot === null) return;
    const state = this.sessionState.getStream(sessionKey);
    if (state === undefined || state.messageId === 0) return;
    state.timer = null;

    const html = markdownToTelegramHtml(state.accumulated);
    try {
      await this.bot.api.editMessageText(state.chatId, state.messageId, html, {
        parse_mode: 'HTML',
      });
    } catch (err) {
      if (this.isHtmlParseError(err)) {
        // Fallback: edit with raw text, no formatting
        try {
          await this.bot.api.editMessageText(state.chatId, state.messageId, state.accumulated);
        } catch {
          // Give up — will try again on next chunk
        }
      } else {
        // Throttling or deleted message — log and continue accumulating
        console.error('[telegram] editMessageText during stream failed:', err);
      }
    }
  }

  /**
   * Resolve a chatId from a session key.
   * Handles both "telegram:<userId>" and "main:telegram:<userId>" formats.
   * Checks sessionState first, then parses the key directly. Returns null if undetermined.
   */
  private resolveChatIdFromSession(sessionKey: string): number | null {
    // Normalize to local key format (strip "main:" prefix if present)
    const localKey = this.toLocalSessionKey(sessionKey);

    // First: check sessionState (single source of truth)
    const stored = this.sessionState.getChatId(localKey);
    if (stored !== undefined) return stored;

    // Fallback: parse the ID directly from the session key
    const prefix = 'telegram:';
    if (localKey.startsWith(prefix)) {
      const parsed = parseInt(localKey.slice(prefix.length), 10);
      if (!isNaN(parsed)) return parsed;
    }
    return null;
  }

  // ─── Tool Progress (ToolCallEvent / ToolResultEvent) ──────────────────────

  /** Telegram message character limit */
  private static readonly TG_MSG_LIMIT = 4096;
  /** Safety margin below the limit to avoid edge-case overflows from HTML escaping */
  private static readonly TG_MSG_SAFE_LIMIT = 3900;

  /**
   * Handle a tool call event — create or update the progress message.
   * Shows which tools are being called with a spinner-style indicator,
   * interleaved with the model's inline reasoning text (if present).
   */
  private async handleToolCall(event: ToolCallEvent): Promise<void> {
    if (this.bot === null) return;

    const rawKey = event.sessionKey;
    if (!rawKey) return;

    const sessionKey = this.toLocalSessionKey(rawKey);
    const chatId = this.resolveChatIdFromSession(sessionKey);
    if (chatId === null) return;

    // If there's an active stream from iteration 0, finalize it now.
    // The streamed content was the model's initial response before it decided
    // to call tools. That content is already visible to the user — flush the
    // last edit and release the placeholder so the final MessageSendEvent
    // doesn't overwrite it with only the post-tool-call response.
    const stream = this.sessionState.getStream(sessionKey);
    if (stream !== undefined) {
      if (stream.timer !== null) {
        clearTimeout(stream.timer);
        stream.timer = null;
      }
      // Do a final flush so the streamed text is complete
      if (stream.messageId > 0) {
        const html = markdownToTelegramHtml(stream.accumulated);
        try {
          await this.bot.api.editMessageText(stream.chatId, stream.messageId, html, {
            parse_mode: 'HTML',
          });
        } catch {
          // Best effort — the message may have been deleted
        }
      }
      this.sessionState.clearStream(sessionKey);
    }

    let state = this.sessionState.getToolProgress(sessionKey);

    if (state === undefined) {
      // First tool call — create state and add content + tool segments
      state = this.sessionState.getOrCreateToolProgress(sessionKey, chatId);

      if (event.content) {
        state.segments.push({ kind: 'narrative', text: event.content });
      }
      const toolEntry: ToolProgressEntry = { name: event.tool, status: 'running' };
      state.segments.push({ kind: 'tool', entry: toolEntry });
      state.tools.push(toolEntry);

      try {
        const text = this.formatToolProgressSegments(state.segments);
        state.currentMessageChars = text.length;
        const sent = await this.bot.api.sendMessage(chatId, text, { parse_mode: 'HTML' });
        state.messageIds.push(sent.message_id);
        state.messageId = sent.message_id;
        // Flush any tool updates that accumulated while we were awaiting
        if (state.segments.length > 2 || state.tools.some(t => t.status !== 'running')) {
          this.scheduleToolProgressUpdate(sessionKey);
        }
      } catch (err) {
        console.error('[telegram] failed to send tool progress message:', err);
        this.sessionState.clearToolProgress(sessionKey);
      }
      return;
    }

    // Subsequent tool call — add narrative (if present) and tool segments
    if (event.content) {
      state.segments.push({ kind: 'narrative', text: event.content });
    }
    const toolEntry: ToolProgressEntry = { name: event.tool, status: 'running' };
    state.segments.push({ kind: 'tool', entry: toolEntry });
    state.tools.push(toolEntry);

    // Check if we need to split to a new message
    const currentMsgId = state.messageIds[state.messageIds.length - 1] ?? 0;
    if (currentMsgId > 0) {
      const projected = this.formatToolProgressSegments(state.segments);
      if (projected.length > TelegramChannelPlugin.TG_MSG_SAFE_LIMIT) {
        // Current message is getting too long — split
        await this.splitToolProgressMessage(sessionKey, state);
      } else {
        this.scheduleToolProgressUpdate(sessionKey);
      }
    }
  }

  /**
   * Finalize the current tool progress message and start a new one.
   * Called when the rendered content would exceed Telegram's 4096 char limit.
   */
  private async splitToolProgressMessage(
    sessionKey: string,
    state: import('../../sessions/session-state.js').TelegramToolProgressComponent,
  ): Promise<void> {
    if (this.bot === null) return;

    // Flush current message one last time
    const currentMsgId = state.messageIds[state.messageIds.length - 1] ?? 0;
    if (currentMsgId > 0) {
      const text = this.formatToolProgressSegments(state.segments);
      try {
        await this.bot.api.editMessageText(state.chatId, currentMsgId, text, {
          parse_mode: 'HTML',
        });
      } catch {
        // Best effort
      }
    }

    // Find where to split: keep only the segments that belong to the new message.
    // We'll find the last narrative block (the most recent reasoning text) as the
    // split point. Everything before it stays in the old message; the narrative
    // and everything after goes to the new message.
    let splitIdx = state.segments.length;
    for (let i = state.segments.length - 1; i >= 0; i--) {
      if (state.segments[i]!.kind === 'narrative') {
        splitIdx = i;
        break;
      }
    }

    // If no narrative found, just take the last few tool entries
    if (splitIdx === state.segments.length) {
      splitIdx = Math.max(0, state.segments.length - 5);
    }

    const newSegments = state.segments.slice(splitIdx);

    // Send a new message with only the new segments
    try {
      const newText = this.formatToolProgressSegments(newSegments);
      state.currentMessageChars = newText.length;
      const sent = await this.bot.api.sendMessage(state.chatId, newText, { parse_mode: 'HTML' });
      state.messageIds.push(sent.message_id);
      state.messageId = sent.message_id;

      // Replace segments with only the carried-forward ones (old ones are frozen in old message)
      state.segments = newSegments;
    } catch (err) {
      console.error('[telegram] failed to send split tool progress message:', err);
      // Keep accumulating on the existing message
    }
  }

  /**
   * Handle a tool result event — mark the tool as done/error and update.
   * Updates both the compat `tools` array and the corresponding segment entry.
   */
  private async handleToolResult(event: ToolResultEvent): Promise<void> {
    const rawKey = event.sessionKey;
    if (!rawKey) return;

    const sessionKey = this.toLocalSessionKey(rawKey);
    const state = this.sessionState.getToolProgress(sessionKey);
    if (state === undefined) return;

    // Find the matching running tool in the compat array
    for (let i = state.tools.length - 1; i >= 0; i--) {
      const entry = state.tools[i]!;
      if (entry.name === event.tool && entry.status === 'running') {
        entry.status = event.error !== undefined ? 'error' : 'done';
        if (event.error !== undefined) {
          entry.summary = event.error.slice(0, 60);
        }
        break;
      }
    }

    // The segment entries reference the same ToolProgressEntry objects,
    // so the status update above propagates automatically. Just schedule render.
    this.scheduleToolProgressUpdate(sessionKey);
  }

  /**
   * Schedule a debounced update to the tool progress message.
   * Batches rapid tool call/result pairs to avoid hitting edit rate limits.
   */
  private scheduleToolProgressUpdate(sessionKey: string): void {
    const state = this.sessionState.getToolProgress(sessionKey);
    if (state === undefined) return;

    if (state.timer !== null) clearTimeout(state.timer);
    state.timer = setTimeout(() => {
      void this.flushToolProgressUpdate(sessionKey);
    }, 300); // Slightly faster than stream debounce — tool updates are small
  }

  private async flushToolProgressUpdate(sessionKey: string): Promise<void> {
    if (this.bot === null) return;
    const state = this.sessionState.getToolProgress(sessionKey);
    if (state === undefined) return;

    const currentMsgId = state.messageIds[state.messageIds.length - 1] ?? 0;
    if (currentMsgId === 0) return;
    state.timer = null;

    const text = this.formatToolProgressSegments(state.segments);
    state.currentMessageChars = text.length;
    try {
      await this.bot.api.editMessageText(state.chatId, currentMsgId, text, {
        parse_mode: 'HTML',
      });
    } catch (err) {
      console.error('[telegram] editMessageText during tool progress failed:', err);
    }
  }

  /**
   * Format the tool progress list as an HTML message.
   * Uses emoji indicators for status:
   *   ⏳ running  ✅ done  ❌ error
   * @deprecated Use formatToolProgressSegments instead.
   */
  private formatToolProgress(tools: ToolProgressEntry[]): string {
    const lines = tools.map((t) => {
      const icon = t.status === 'running' ? '⏳' : t.status === 'done' ? '✅' : '❌';
      const suffix = t.summary ? ` — ${this.escapeHtml(t.summary)}` : '';
      return `${icon} <code>${this.escapeHtml(t.name)}</code>${suffix}`;
    });
    return lines.join('\n');
  }

  /**
   * Format interleaved narrative + tool segments as an HTML message.
   * Narrative blocks are rendered as italic text (the model's reasoning),
   * tool entries get emoji status indicators.
   */
  private formatToolProgressSegments(segments: ToolProgressSegment[]): string {
    const parts: string[] = [];

    for (const seg of segments) {
      if (seg.kind === 'narrative') {
        // Render narrative text as-is (no truncation, no italic)
        parts.push(this.escapeHtml(seg.text));
      } else {
        const t = seg.entry;
        const icon = t.status === 'running' ? '⏳' : t.status === 'done' ? '✅' : '❌';
        const suffix = t.summary ? ` — ${this.escapeHtml(t.summary)}` : '';
        parts.push(`${icon} <code>${this.escapeHtml(t.name)}</code>${suffix}`);
      }
    }

    return parts.join('\n');
  }

  private escapeHtml(text: string): string {
    return text
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;');
  }

  /**
   * Check if a Telegram API error is an HTML parse failure.
   * Telegram returns 400 with "can't parse entities" when HTML is malformed.
   */
  private isHtmlParseError(err: unknown): boolean {
    const msg = String(err).toLowerCase();
    return msg.includes("can't parse entities") ||
           msg.includes('bad request: can\'t parse') ||
           msg.includes('unsupported start tag') ||
           msg.includes('unmatched end tag');
  }

  // ─── Inference Cancelled ─────────────────────────────────────────────────

  /**
   * Handle inference cancellation (triggered by /stop).
   * Clears any active streaming placeholder or tool progress message for the
   * cancelled session so the next response sends fresh instead of trying to
   * edit a stale message.
   */
  private handleCancelled(event: InferenceCancelledEvent): void {
    if (event.channel !== 'telegram' && event.channel !== '') return;

    const sessionKey = this.toLocalSessionKey(event.sessionKey ?? '');
    if (!sessionKey) return;

    // Clear all Telegram-specific state for this session
    this.sessionState.clearStream(sessionKey);
    this.sessionState.clearToolProgress(sessionKey);
    this.sessionState.stopTyping(sessionKey);

    console.log(`[telegram] cleared streaming/progress state for cancelled session ${sessionKey}`);
  }

  // ─── Reactions ───────────────────────────────────────────────────────────

  /**
   * Set an emoji reaction on a message.
   * Exposed as a public utility for the agent runtime.
   */
  async react(chatId: number, messageId: number, emoji: string): Promise<void> {
    if (this.bot === null) {
      console.error('[telegram] react() called before start()');
      return;
    }
    try {
      await this.bot.api.setMessageReaction(chatId, messageId, [
        { type: 'emoji', emoji },
      ]);
    } catch (err) {
      console.error('[telegram] setMessageReaction failed:', err);
    }
  }
}
