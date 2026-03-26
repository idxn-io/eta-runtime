/**
 * src/sessions/index.ts
 *
 * Public API barrel export for Eta's session management module.
 * Import session types and classes from 'src/sessions' or relative paths.
 */

// ─── Types ────────────────────────────────────────────────────────────────────
export type {
  Session,
  SessionMessage,
  SessionToolCall,
  SessionToolResult,
  SessionMetadata,
  SessionSummary,
  SessionConfig,
  CompactionResult,
} from './types.js';

// ─── Token Estimator ──────────────────────────────────────────────────────────
export { TokenEstimator } from './token-estimator.js';

// ─── Session Store ────────────────────────────────────────────────────────────
export { SessionStore } from './session-store.js';
export type { SessionListFilter } from './session-store.js';

// ─── Session Manager ──────────────────────────────────────────────────────────
export { SessionManager } from './session-manager.js';

// ─── Compactor ────────────────────────────────────────────────────────────────
export { Compactor } from './compactor.js';

// ─── Session Tools ────────────────────────────────────────────────────────────
export { createSessionTools } from './tools.js';

// ─── Repair ───────────────────────────────────────────────────────────────────
export { repairHistory } from './repair.js';

// ─── Session State (ECS-style runtime state) ─────────────────────────────────
export { SessionStateStore } from './session-state.js';
export type {
  SessionState,
  InferenceComponent,
  MessageQueueComponent,
  GroupDelayComponent,
  TelegramStreamComponent,
  TelegramToolProgressComponent,
  TelegramTypingComponent,
} from './session-state.js';

// ─── Session Events ───────────────────────────────────────────────────────────
export {
  SessionCreatedEvent,
  SessionCompactedEvent,
  SessionPreCompactionEvent,
  SessionArchivedEvent,
  SessionHistoryRequestEvent,
  SessionHistoryResponseEvent,
} from './session-events.js';

// ─── Session Overrides ────────────────────────────────────────────────────────
export { SessionOverrideManager } from './session-overrides.js';
export type {
  LeaseSpec,
  ThinkingConfig,
  SessionConfigOverride,
  SessionOverrideEntry,
  ModePreset,
} from './session-overrides.js';
export {
  SessionOverrideAppliedEvent,
  SessionOverrideExpiredEvent,
} from './session-overrides.js';
