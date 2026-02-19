/**
 * src/runtime/index.ts
 *
 * Public API barrel export for Eta's runtime module.
 */

// ─── Internal Types (used by boot internals) ─────────────────────────────────
export type {
  AgentConfig,
  PersonaConfig as AgentPersonaConfig,
  ChannelConfig as AgentChannelConfig,
  ProviderConfig as AgentProviderConfig,
  SchedulerConfig as AgentSchedulerConfig,
} from './types.js';

// ─── External Config Types (user-facing, for eta.js) ─────────────────────────
export type {
  EtaConfig,
  ProviderConfig,
  ChannelConfig,
  PersonaConfig,
  SchedulerConfig,
  BrowserChannelConfig,
  TelegramChannelConfig,
} from './config-types.js';

// ─── Context Builder ──────────────────────────────────────────────────────────
export { ContextBuilder } from './context-builder.js';

// ─── Agent Runtime ────────────────────────────────────────────────────────────
export { AgentRuntime } from './agent-runtime.js';

// ─── Command Router ───────────────────────────────────────────────────────────
export { CommandRouter } from './command-router.js';

// ─── Boot ─────────────────────────────────────────────────────────────────────
export { boot } from './boot.js';
export type { BootResult } from './boot.js';
