/**
 * src/channels/shortwave/plugin.ts
 *
 * Shortwave IRC channel plugin for Eta.
 *
 * Connects to Shortwave's Ergo IRCd as a bot user, joins configured channels,
 * and bridges messages to/from Eta's event bus.
 *
 * Design:
 * - Single session for all IRC activity: main:shortwave:irc
 * - Active channels: every message triggers inference
 * - Observe channels: only mentions trigger inference
 * - History fetched on connect via CHATHISTORY
 * - No streaming (IRC messages are atomic)
 * - echo-message filtered (don't trigger on own messages)
 */

import type { EventBus, Unsubscribe } from '../../core/event-bus.js';
import {
  MessageReceivedEvent,
  MessageSendEvent,
  InferenceChunkEvent,
} from '../../core/event-types.js';
import type { ChannelActions, ChannelCapabilities, ChannelPlugin } from '../types.js';
import { IRCClient } from './irc-client.js';
import { ShortwaveActions } from './actions.js';
import { markdownToIrc, splitMessage, stripIrcFormatting } from './formatter.js';
import { parsePrefix } from './parser.js';
import type { ShortwaveChannelConfig } from './types.js';

const SOURCE = 'shortwave';
const SESSION_USER_ID = 'irc'; // Single session for all IRC

export class ShortwaveChannelPlugin implements ChannelPlugin {
  readonly id = 'shortwave';

  private bus: EventBus | null = null;
  private client: IRCClient;
  private unsubscribes: Unsubscribe[] = [];
  private shortwaveActions: ShortwaveActions | null = null;

  // Track the last channel a message came from for response routing
  private lastInboundChannel: string | null = null;

  // Mention patterns compiled to regexes for efficiency
  private mentionRegexes: RegExp[];

  // Channel sets for quick lookup
  private activeSet: Set<string>;
  private observeSet: Set<string>;

  constructor(private readonly config: ShortwaveChannelConfig) {
    this.client = new IRCClient({
      url: config.server.url,
      nick: config.server.nick,
      account: config.server.account,
      password: config.server.password,
      saslMechanism: config.server.saslMechanism ?? 'PLAIN',
      autoReconnect: true,
      reconnectDelay: 5000,
    });

    this.mentionRegexes = (config.mentionPatterns ?? []).map(
      (p) => new RegExp(`\\b${escapeRegex(p)}\\b`, 'i'),
    );

    this.activeSet = new Set(config.activeChannels ?? []);
    this.observeSet = new Set(config.observeChannels ?? []);
  }

  async start(bus: EventBus): Promise<void> {
    this.bus = bus;

    // Subscribe to outbound messages
    const unsubSend = bus.subscribe(MessageSendEvent, (event) => {
      if (event.channel === this.id) {
        void this.handleSend(event);
      }
    });
    this.unsubscribes.push(unsubSend);

    // Wire IRC client events
    this.client.on('registered', (_nick) => {
      console.log(`[${SOURCE}] connected as ${this.config.server.nick}`);
      // Join all configured channels
      for (const ch of this.config.channels) {
        this.client.send(`JOIN ${ch}`);
      }
    });

    this.client.on('join', (channel, nick) => {
      // When WE join, fetch history
      if (nick === this.config.server.nick) {
        console.log(`[${SOURCE}] joined ${channel}, fetching history`);
        this.client.send(`CHATHISTORY LATEST ${channel} * 20`);
      }
    });

    this.client.on('privmsg', (target, nick, message, tags) => {
      this.handlePrivmsg(target, nick, message, tags);
    });

    this.client.on('error', (err) => {
      console.error(`[${SOURCE}] IRC error:`, err.message);
    });

    // Connect
    this.client.connect();
  }

  async stop(): Promise<void> {
    for (const unsub of this.unsubscribes) unsub();
    this.unsubscribes = [];
    this.client.disconnect('Eta shutting down');
  }

  async handleSend(event: MessageSendEvent): Promise<void> {
    if (event.channel !== this.id) return;

    const text = markdownToIrc(event.content);

    // Determine target channel from response content or fallback
    let target = this.lastInboundChannel ?? this.config.activeChannels[0] ?? this.config.channels[0];

    // Check if response starts with [#channel]
    const channelMatch = text.match(/^\[?(#\S+)\]?\s*/);
    if (channelMatch) {
      target = channelMatch[1];
    }

    if (!target) {
      console.warn(`[${SOURCE}] no target channel for outbound message`);
      return;
    }

    const cleanText = text.replace(/^\[?#\S+\]?\s*/, '');
    const chunks = splitMessage(cleanText);

    for (const chunk of chunks) {
      this.client.send(`PRIVMSG ${target} :${chunk}`);
    }
  }

  capabilities(): ChannelCapabilities {
    return {
      reactions: false,
      inlineButtons: false,
      streaming: false,
      mediaTypes: [],
      formatting: 'plain',
    };
  }

  get actions(): ChannelActions | null {
    if (!this.shortwaveActions && this.client) {
      this.shortwaveActions = new ShortwaveActions(this.client);
    }
    return this.shortwaveActions;
  }

  // ─── Internal ──────────────────────────────────────────────────────────────

  private handlePrivmsg(
    target: string,
    nick: string,
    message: string,
    tags: Record<string, string | true>,
  ): void {
    // Filter echo-message (our own messages echoed back)
    if (nick === this.config.server.nick) return;

    const cleanMessage = stripIrcFormatting(message);
    const isChannel = target.startsWith('#');
    const isDM = !isChannel;

    // Determine if this should trigger inference
    let shouldTrigger = false;

    if (isDM) {
      // DMs always trigger
      shouldTrigger = true;
    } else if (this.activeSet.has(target)) {
      // Active channel — always trigger
      shouldTrigger = true;
    } else if (this.observeSet.has(target)) {
      // Observe channel — only on mention
      shouldTrigger = this.mentionRegexes.some((re) => re.test(cleanMessage));
    }

    // Track last inbound channel for response routing
    if (isChannel) {
      this.lastInboundChannel = target;
    }

    if (!shouldTrigger || !this.bus) return;

    // Format: [#channel] <nick> message
    const content = isChannel
      ? `[${target}] <${nick}> ${cleanMessage}`
      : `[DM] <${nick}> ${cleanMessage}`;

    // Extract message ID from tags for threading
    const msgId = typeof tags['msgid'] === 'string' ? tags['msgid'] : undefined;

    this.bus.emitSync(
      new MessageReceivedEvent(
        this.id,
        SESSION_USER_ID,
        content,
        undefined, // no media
        msgId,
        SOURCE,
      ),
    );
  }
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

function escapeRegex(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
