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
export { InferenceLoop, IterationLimitError, EmptyResponseError } from './inference-loop.js';
export type { LoopExit } from './inference-loop.js';
export type { ContextCeilingOptions } from './inference-loop.js';

// ─── Core Tools (individual exports for selective registration) ───────────────
export { execTool, execReadTool, execKillTool, execListTool, execWaitTool, backgroundSessions, killAllForSession, getExecComponent } from './core/exec.js';
export type { ExecProcess, ExecProcessComponent } from './core/exec.js';
export { readTool, writeTool, editTool } from './core/files.js';
export { webSearchTool, webFetchTool, webReadTool } from './core/web.js';
export type { FetchBuffer } from './core/web.js';
export { sessionStatusTool } from './core/session-status.js';
export { createMessageTool } from './core/message.js';
export { createThinkingTool, resolveThinkingApproval } from './core/thinking.js';
export type { ThinkingToolDeps } from './core/thinking.js';
export { createImageTool } from './core/image.js';
export { createPtyTools } from './core/pty.js';
export { createLockTools } from './core/lock.js';
export { withLockCheck, withExecAdvisory, execLockAdvisory } from './lockfile.js';

// ─── registerCoreTools ────────────────────────────────────────────────────────

import type { ToolRegistry } from './registry.js';
import { execTool, execReadTool, execKillTool, execListTool, execWaitTool } from './core/exec.js';
import { readTool, writeTool, editTool } from './core/files.js';
import { webSearchTool, webFetchTool, webReadTool } from './core/web.js';
import { sessionStatusTool } from './core/session-status.js';
import { createPtyTools } from './core/pty.js';
import { createLockTools } from './core/lock.js';
import { withLockCheck, withExecAdvisory } from './lockfile.js';

/**
 * Register all built-in core tools into the provided registry.
 *
 * Call this once at agent startup:
 *   const registry = new ToolRegistry();
 *   registerCoreTools(registry, 'spiral');
 *
 * @param agentName Used for lockfile tenant identification. Falls back to 'unknown'.
 */
export function registerCoreTools(registry: ToolRegistry, agentName = 'unknown'): void {
  // exec is wrapped with lockfile advisory (soft — surfaces info, doesn't block)
  registry.register(withExecAdvisory(execTool, agentName));
  registry.register(execReadTool);
  registry.register(execKillTool);
  registry.register(execListTool);
  registry.register(execWaitTool);
  registry.register(readTool);
  // write and edit are wrapped with lockfile checking (hard — blocks on conflict)
  registry.register(withLockCheck(writeTool, agentName));
  registry.register(withLockCheck(editTool, agentName));
  registry.register(webSearchTool);
  registry.register(webFetchTool);
  registry.register(webReadTool);
  registry.register(sessionStatusTool);

  // Lock management tools
  for (const tool of createLockTools(agentName)) {
    registry.register(tool);
  }

  // PTY tools (persistent terminal sessions)
  for (const tool of createPtyTools()) {
    registry.register(tool);
  }
}
