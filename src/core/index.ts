/**
 * src/core/index.ts
 *
 * Public API barrel export for µOrchestrator's core module.
 * Import everything you need from '@uorchestrator/core' (or 'src/core').
 */

// ─── Event Base ───────────────────────────────────────────────────────────────
export { BaseEvent } from './events.js';

// ─── Event Bus ────────────────────────────────────────────────────────────────
export { EventBus } from './event-bus.js';
export type { EventClass, EventHandler, Unsubscribe } from './event-bus.js';

// ─── State Flags ──────────────────────────────────────────────────────────────
export { StateChangeFlag, isDirty, markDirty, clearDirty } from './state-flags.js';

// ─── Event Types ──────────────────────────────────────────────────────────────
export {
  MessageReceivedEvent,
  MessageSendEvent,
  InferenceRequestEvent,
  InferenceResponseEvent,
  InferenceChunkEvent,
  ToolCallEvent,
  ToolResultEvent,
  SchedulerFiredEvent,
  ModuleLoadedEvent,
  ModuleUnloadedEvent,
  ErrorEvent,
} from './event-types.js';

export type {
  MediaAttachment,
  ConversationMessage,
  ToolDefinition,
  ToolCall,
  ErrorSeverity,
} from './event-types.js';
