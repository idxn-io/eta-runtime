/**
 * src/tools/index.ts
 *
 * Public API barrel export for Eta's tool layer.
 *
 * Also exports `registerCoreTools` — a convenience function that registers
 * all built-in tools into a ToolRegistry in one call.
 */

// ─── Types ────────────────────────────────────────────────────────────────────
export type { ToolDefinition, ToolHandler, ToolContext, ToolResult, JSONSchema } from './types.js';

// Re-export ToolCall from core (tools consumers import from one place)
export type { ToolCall } from './types.js';

// ─── Registry ─────────────────────────────────────────────────────────────────
export { ToolRegistry } from './registry.js';

// ─── Inference Loop ───────────────────────────────────────────────────────────
export { InferenceLoop } from './inference-loop.js';
export type { ContextCeilingOptions } from './inference-loop.js';

// ─── Core Tools (individual exports for selective registration) ───────────────
export { execTool, execReadTool, execKillTool, execListTool, backgroundSessions, killAllForSession, getExecComponent } from './core/exec.js';
export type { ExecProcess, ExecProcessComponent } from './core/exec.js';
export { readTool, writeTool, editTool } from './core/files.js';
export { webSearchTool, webFetchTool } from './core/web.js';
export { sessionStatusTool } from './core/session-status.js';
export { createMessageTool } from './core/message.js';
export { createImageTool } from './core/image.js';
export { createPtyTools } from './core/pty.js';

// ─── registerCoreTools ────────────────────────────────────────────────────────

import type { ToolRegistry } from './registry.js';
import { execTool, execReadTool, execKillTool, execListTool } from './core/exec.js';
import { readTool, writeTool, editTool } from './core/files.js';
import { webSearchTool, webFetchTool } from './core/web.js';
import { sessionStatusTool } from './core/session-status.js';
import { createPtyTools } from './core/pty.js';

/**
 * Register all built-in core tools into the provided registry.
 *
 * Call this once at agent startup:
 *   const registry = new ToolRegistry();
 *   registerCoreTools(registry);
 */
export function registerCoreTools(registry: ToolRegistry): void {
  registry.register(execTool);
  registry.register(execReadTool);
  registry.register(execKillTool);
  registry.register(execListTool);
  registry.register(readTool);
  registry.register(writeTool);
  registry.register(editTool);
  registry.register(webSearchTool);
  registry.register(webFetchTool);
  registry.register(sessionStatusTool);

  // PTY tools (persistent terminal sessions)
  for (const tool of createPtyTools()) {
    registry.register(tool);
  }
}
