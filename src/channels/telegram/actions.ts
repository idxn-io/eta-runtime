/**
 * src/channels/telegram/actions.ts
 *
 * TelegramActions — proactive outbound messaging via the grammY Bot API.
 *
 * Implements the ChannelActions interface so the message tool can drive
 * Telegram without importing from the telegram/ directory directly.
 *
 * Dependency rule: only imports from core/ (via types) and sibling files.
 * The ChannelActions interface lives in channels/types.ts which is acceptable
 * because actions.ts is itself inside the channels/ domain.
 *
 * Error handling:
 *   All methods catch Telegram API errors, log them, and surface a descriptive
 *   Error rather than crashing the agent or leaving the tool call unanswered.
 */

import { createReadStream } from 'node:fs';
import { basename } from 'node:path';
import { stat } from 'node:fs/promises';
import { InputFile } from 'grammy';
import type { ChannelActions, SendOptions, SendResult, SendFileOptions } from '../types.js';
import type { BotLike } from './plugin.js';

// ─── TelegramActions ──────────────────────────────────────────────────────────

/**
 * Proactive Telegram actions backed by a BotLike instance.
 *
 * Constructed by TelegramChannelPlugin after the bot has started.
 * The plugin exposes it via the `actions` getter so boot.ts can
 * register it with the message tool.
 */
export class TelegramActions implements ChannelActions {
  constructor(private readonly bot: BotLike) {}

  /**
   * Send a message to a Telegram chat.
   *
   * @param target  Telegram chat ID as a string (numeric, e.g. "123456789")
   * @param content Message text (Markdown will be converted to HTML)
   * @param options Optional send settings (silent, replyTo, buttons, parseMode)
   */
  async send(target: string, content: string, options?: SendOptions): Promise<SendResult> {
    const chatId = parseInt(target, 10);
    if (isNaN(chatId)) {
      throw new Error(`Invalid Telegram chat ID: '${target}' — must be a numeric string`);
    }

    const other: Record<string, unknown> = {};

    // Determine parse mode
    const parseMode = options?.parseMode ?? 'html';
    if (parseMode === 'html') {
      other['parse_mode'] = 'HTML';
    } else if (parseMode === 'markdown') {
      other['parse_mode'] = 'Markdown';
    }
    // 'plain' → no parse_mode

    if (options?.silent === true) {
      other['disable_notification'] = true;
    }

    if (options?.replyTo !== undefined) {
      const replyMsgId = parseInt(options.replyTo, 10);
      if (!isNaN(replyMsgId)) {
        other['reply_parameters'] = { message_id: replyMsgId };
      }
    }

    if (options?.buttons !== undefined && options.buttons.length > 0) {
      // Build inline keyboard — grammY InlineKeyboard format
      const keyboard = options.buttons.map((row) =>
        row.map((btn) => {
          if (btn.url !== undefined) {
            return { text: btn.text, url: btn.url };
          }
          return { text: btn.text, callback_data: btn.callbackData ?? btn.text };
        }),
      );
      other['reply_markup'] = { inline_keyboard: keyboard };
    }

    let result: { message_id: number };
    try {
      result = await this.bot.api.sendMessage(chatId, content, other);
    } catch (err) {
      // If HTML parsing failed, retry without formatting
      if (other['parse_mode'] && this.isHtmlParseError(err)) {
        console.warn('[telegram-actions] HTML parse failed, retrying as plaintext');
        const plainOther = { ...other };
        delete plainOther['parse_mode'];
        try {
          result = await this.bot.api.sendMessage(chatId, content, plainOther);
        } catch (retryErr) {
          throw new Error(`Telegram sendMessage failed (plaintext fallback): ${String(retryErr)}`);
        }
      } else {
        throw new Error(`Telegram sendMessage failed: ${String(err)}`);
      }
    }

    return {
      messageId: result.message_id.toString(),
      chatId: target,
      timestamp: Date.now(),
    };
  }

  /**
   * Check if a Telegram API error is an HTML parse failure.
   */
  private isHtmlParseError(err: unknown): boolean {
    const msg = String(err).toLowerCase();
    return msg.includes("can't parse entities") ||
           msg.includes('bad request: can\'t parse') ||
           msg.includes('unsupported start tag') ||
           msg.includes('unmatched end tag');
  }

  /**
   * React to a Telegram message with an emoji.
   *
   * @param messageId  Telegram message ID as a string
   * @param chatId     Telegram chat ID as a string
   * @param emoji      Emoji character (e.g. "👍", "❤️")
   */
  async react(messageId: string, chatId: string, emoji: string): Promise<void> {
    const msgId = parseInt(messageId, 10);
    const cid = parseInt(chatId, 10);

    if (isNaN(msgId)) throw new Error(`Invalid messageId: '${messageId}'`);
    if (isNaN(cid)) throw new Error(`Invalid chatId: '${chatId}'`);

    try {
      await this.bot.api.setMessageReaction(cid, msgId, [
        { type: 'emoji', emoji },
      ]);
    } catch (err) {
      throw new Error(`Telegram setMessageReaction failed: ${String(err)}`);
    }
  }

  /**
   * Reply to a specific Telegram message.
   *
   * @param messageId  Telegram message ID to reply to (as a string)
   * @param chatId     Telegram chat ID as a string
   * @param content    Reply text
   */
  async reply(messageId: string, chatId: string, content: string): Promise<void> {
    const msgId = parseInt(messageId, 10);
    const cid = parseInt(chatId, 10);

    if (isNaN(msgId)) throw new Error(`Invalid messageId: '${messageId}'`);
    if (isNaN(cid)) throw new Error(`Invalid chatId: '${chatId}'`);

    try {
      await this.bot.api.sendMessage(cid, content, {
        reply_parameters: { message_id: msgId },
      });
    } catch (err) {
      throw new Error(`Telegram reply failed: ${String(err)}`);
    }
  }

  /**
   * Delete a Telegram message.
   *
   * @param messageId  Telegram message ID as a string
   * @param chatId     Telegram chat ID as a string
   */
  async delete(messageId: string, chatId: string): Promise<void> {
    const msgId = parseInt(messageId, 10);
    const cid = parseInt(chatId, 10);

    if (isNaN(msgId)) throw new Error(`Invalid messageId: '${messageId}'`);
    if (isNaN(cid)) throw new Error(`Invalid chatId: '${chatId}'`);

    try {
      await this.bot.api.deleteMessage(cid, msgId);
    } catch (err) {
      throw new Error(`Telegram deleteMessage failed: ${String(err)}`);
    }
  }

  /**
   * Edit a previously sent Telegram message.
   *
   * @param messageId  Telegram message ID as a string
   * @param chatId     Telegram chat ID as a string
   * @param content    New message text
   */
  async edit(messageId: string, chatId: string, content: string): Promise<void> {
    const msgId = parseInt(messageId, 10);
    const cid = parseInt(chatId, 10);

    if (isNaN(msgId)) throw new Error(`Invalid messageId: '${messageId}'`);
    if (isNaN(cid)) throw new Error(`Invalid chatId: '${chatId}'`);

    try {
      await this.bot.api.editMessageText(cid, msgId, content);
    } catch (err) {
      throw new Error(`Telegram editMessageText failed: ${String(err)}`);
    }
  }

  /**
   * Send a file (audio, voice, document) to a Telegram chat.
   *
   * @param target   Telegram chat ID as a string (numeric)
   * @param filePath Absolute path to the file on disk
   * @param options  File type, caption, duration, etc.
   */
  async sendFile(target: string, filePath: string, options?: SendFileOptions): Promise<SendResult> {
    const chatId = parseInt(target, 10);
    if (isNaN(chatId)) {
      throw new Error(`Invalid Telegram chat ID: '${target}' — must be a numeric string`);
    }

    // Verify file exists
    try {
      await stat(filePath);
    } catch {
      throw new Error(`File not found: ${filePath}`);
    }

    const fileType = options?.type ?? 'audio';
    const other: Record<string, unknown> = {};

    if (options?.caption) other['caption'] = options.caption;
    if (options?.duration) other['duration'] = options.duration;
    if (options?.silent) other['disable_notification'] = true;
    if (options?.replyTo) {
      const replyMsgId = parseInt(options.replyTo, 10);
      if (!isNaN(replyMsgId)) {
        other['reply_parameters'] = { message_id: replyMsgId };
      }
    }

    const inputFile = new InputFile(createReadStream(filePath), basename(filePath));

    let result: { message_id: number };
    try {
      switch (fileType) {
        case 'photo':
          result = await this.bot.api.sendPhoto(chatId, inputFile, other);
          break;
        case 'voice':
          result = await this.bot.api.sendVoice(chatId, inputFile, other);
          break;
        case 'audio':
          result = await this.bot.api.sendAudio(chatId, inputFile, other);
          break;
        case 'document':
        default:
          result = await this.bot.api.sendDocument(chatId, inputFile, other);
          break;
      }
    } catch (err) {
      throw new Error(`Telegram sendFile (${fileType}) failed: ${String(err)}`);
    }

    return {
      messageId: result.message_id.toString(),
      chatId: target,
      timestamp: Date.now(),
    };
  }
}
