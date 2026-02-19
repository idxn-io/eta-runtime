/**
 * src/channels/shortwave/index.ts
 * Barrel exports for the Shortwave IRC channel plugin.
 */

export { ShortwaveChannelPlugin } from './plugin.js';
export { ShortwaveActions } from './actions.js';
export { IRCClient } from './irc-client.js';
export type { ShortwaveChannelConfig } from './types.js';
export { markdownToIrc, stripIrcFormatting, splitMessage } from './formatter.js';
export { parseMessage, parsePrefix, formatMessage, isChannel } from './parser.js';
