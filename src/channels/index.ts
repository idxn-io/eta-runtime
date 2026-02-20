/**
 * src/channels/index.ts
 *
 * Public API barrel export for Eta's channels module.
 */

// ─── Shared types ─────────────────────────────────────────────────────────────
export type { ChannelPlugin, ChannelCapabilities, ChannelActions, SendOptions, SendResult } from './types.js';

// ─── Browser channel ─────────────────────────────────────────────────────────
export { BrowserChannelPlugin } from './browser/index.js';
export type { BrowserChannelConfig } from './browser/index.js';

// ─── Telegram channel ─────────────────────────────────────────────────────────
export { TelegramChannelPlugin } from './telegram/index.js';
export type { TelegramChannelConfig } from './telegram/index.js';

// ─── Shortwave IRC channel ───────────────────────────────────────────────────
export { ShortwaveChannelPlugin } from './shortwave/index.js';
export type { ShortwaveChannelConfig } from './shortwave/index.js';

// ─── Mesh (cross-instance) channel ──────────────────────────────────────────
export { MeshHubPlugin, MeshSpokePlugin, MeshMessageEvent, MeshPeerEvent, createMeshTools, createServiceHandlers } from './mesh/index.js';
export type { MeshHubConfig, MeshSpokeConfig, MeshActions, MeshMessage, PeerInfo } from './mesh/index.js';

// ─── Channel manager + tools ────────────────────────────────────────────────
export { ChannelManager } from './manager.js';
export type { ChannelFailure, ChannelStatus } from './manager.js';
export { createChannelTools } from './tools.js';
