/**
 * src/channels/telegram/index.ts
 *
 * Public API barrel export for the Telegram channel plugin.
 */

export { TelegramChannelPlugin } from './plugin.js';
export type { TelegramChannelConfig, BotLike } from './plugin.js';
export { markdownToTelegramHtml, escapeHtml, splitMessage, TELEGRAM_MAX_CHARS } from './formatter.js';
