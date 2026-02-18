/**
 * src/runtime/index.ts
 *
 * Public API barrel export for µOrchestrator's runtime module.
 */

// ─── Types ────────────────────────────────────────────────────────────────────
export type {
  AgentConfig,
  PersonaConfig,
  ChannelConfig,
  ProviderConfig,
  SchedulerConfig,
} from './types.js';

// ─── Context Builder ──────────────────────────────────────────────────────────
export { ContextBuilder } from './context-builder.js';

// ─── Agent Runtime ────────────────────────────────────────────────────────────
export { AgentRuntime } from './agent-runtime.js';

// ─── Boot ─────────────────────────────────────────────────────────────────────
export { boot } from './boot.js';
export type { BootResult } from './boot.js';
