/**
 * src/tools/types.ts
 *
 * Type definitions for the tool execution layer.
 *
 * Design notes:
 * - ToolCall is re-exported from core — same shape, no duplication
 * - ToolDefinition here extends the core shape with a handler function.
 *   The core's ToolDefinition (without handler) is what gets passed to the model;
 *   this layer's ToolDefinition adds execution logic.
 * - ToolResult here is the execution-layer result (success/error shape).
 *   It differs from providers/types.ts ToolResult (which is the "give result
 *   back to the model" shape — toolCallId + content). Both coexist; different concerns.
 * - ToolHandler must never throw. Registry wraps exceptions.
 */

import type { EventBus } from '../core/index.js';

// Re-export ToolCall from core so tool consumers import from one place
export type { ToolCall } from '../core/index.js';

// ─── Tool Execution Result ────────────────────────────────────────────────────

/**
 * Result of a single tool invocation.
 * Always returned, never thrown — the registry wraps handler exceptions.
 */
export interface ToolResult {
  status: 'success' | 'error';
  /** Arbitrary serializable payload on success */
  data?: unknown;
  /** Human-readable error description on failure */
  error?: string;
}

// ─── Tool Context ─────────────────────────────────────────────────────────────

/**
 * Runtime context passed to every tool handler.
 * Tools may emit events (for observability) but must not call tools recursively.
 */
export interface ToolContext {
  /** The session this tool invocation belongs to */
  sessionKey: string;
  /** Absolute path of the agent's working directory; relative file paths resolve here */
  workspaceDir: string;
  /** Event bus — tools can emit diagnostic events (ToolCallEvent, ToolResultEvent, etc.) */
  bus: EventBus;
}

// ─── Tool Handler ─────────────────────────────────────────────────────────────

/**
 * The function that executes a tool invocation.
 * Receives the parsed arguments and the runtime context.
 * Must return a ToolResult — never throw. Exceptions are caught by the registry.
 */
export type ToolHandler = (
  params: Record<string, unknown>,
  context: ToolContext,
) => Promise<ToolResult>;

// ─── Tool Definition ─────────────────────────────────────────────────────────

/**
 * Full tool definition as registered in ToolRegistry.
 * Extends the core schema-only shape with the executable handler.
 *
 * getSchemas() strips handler before passing to the model (models don't execute code).
 */
export interface ToolDefinition {
  name: string;
  description: string;
  /** JSON Schema for the tool's parameters object */
  parameters: Record<string, unknown>;
  handler: ToolHandler;
}

// ─── JSON Schema convenience ──────────────────────────────────────────────────

/** Minimal JSON Schema shape used for parameter declarations */
export interface JSONSchema {
  type: string;
  properties?: Record<string, JSONSchema | { type: string; description?: string; enum?: string[] }>;
  required?: string[];
  description?: string;
  items?: JSONSchema;
  enum?: unknown[];
}
