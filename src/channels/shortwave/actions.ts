/**
 * src/channels/shortwave/actions.ts
 *
 * Proactive channel actions for the Shortwave IRC plugin.
 * Implements ChannelActions so the message tool can send IRC messages.
 */

import type { ChannelActions, SendOptions, SendResult } from '../types.js';
import type { IRCClient } from './irc-client.js';
import { splitMessage, markdownToIrc } from './formatter.js';

export class ShortwaveActions implements ChannelActions {
  constructor(private readonly client: IRCClient) {}

  async send(target: string, content: string, _options?: SendOptions): Promise<SendResult> {
    const formatted = markdownToIrc(content);
    const chunks = splitMessage(formatted);

    for (const chunk of chunks) {
      this.client.send(`PRIVMSG ${target} :${chunk}`);
    }

    return {
      messageId: `irc-${Date.now()}`,
      chatId: target,
      timestamp: Date.now(),
    };
  }

  async reply(messageId: string, chatId: string, content: string): Promise<void> {
    // IRC reply via +draft/reply tag if available
    const formatted = markdownToIrc(content);
    const chunks = splitMessage(formatted);

    for (const chunk of chunks) {
      if (messageId) {
        this.client.send(`@+draft/reply=${messageId} PRIVMSG ${chatId} :${chunk}`);
      } else {
        this.client.send(`PRIVMSG ${chatId} :${chunk}`);
      }
    }
  }
}
