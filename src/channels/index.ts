/**
 * src/channels/index.ts
 *
 * Public API barrel export for µOrchestrator's channels module.
 */

// ─── Shared types ─────────────────────────────────────────────────────────────
export type { ChannelPlugin, ChannelCapabilities } from './types.js';

// ─── Browser channel ─────────────────────────────────────────────────────────
export { BrowserChannelPlugin } from './browser/index.js';
export type { BrowserChannelConfig } from './browser/index.js';
