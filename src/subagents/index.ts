/**
 * src/subagents/index.ts
 *
 * Public API barrel export for Eta's sub-agent spawning module (M11).
 */

// ─── Types ────────────────────────────────────────────────────────────────────
export type { SubAgentConfig, SubAgentRun } from './types.js';

// ─── Manager ──────────────────────────────────────────────────────────────────
export { SubAgentManager } from './manager.js';

// ─── Tools ────────────────────────────────────────────────────────────────────
export { createSubAgentTools } from './tools.js';
