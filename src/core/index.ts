/**
 * src/core/index.ts
 *
 * Public API barrel export for Eta's core module.
 * Import everything you need from '@eta/core' (or 'src/core').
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
  InferenceCancelledEvent,
  ErrorEvent,
} from './event-types.js';

export type {
  MediaAttachment,
  ContentPart,
  MessageContent,
  ConversationMessage,
  ToolDefinition,
  ToolCall,
  ErrorSeverity,
} from './event-types.js';

export { messageToText } from './event-types.js';

// ─── Session Key Parser ───────────────────────────────────────────────────────
export { parseSessionKey } from './session-key.js';
export type { ParsedSessionKey } from './session-key.js';
