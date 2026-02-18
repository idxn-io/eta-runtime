/**
 * src/modules/index.ts
 *
 * Public API barrel export for µOrchestrator's module system.
 */

// ─── Types ────────────────────────────────────────────────────────────────────
export type { RuntimeModule, ModuleContext } from './types.js';

// ─── Compiler ─────────────────────────────────────────────────────────────────
export { compileModule } from './compiler.js';

// ─── Loader ───────────────────────────────────────────────────────────────────
export { ModuleLoader } from './loader.js';

// ─── Tools ────────────────────────────────────────────────────────────────────
export { createModuleTools } from './tools.js';
