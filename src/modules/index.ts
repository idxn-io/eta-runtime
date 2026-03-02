/**
 * src/modules/index.ts
 *
 * Public API barrel export for Eta's module system.
 */

// ─── Types ────────────────────────────────────────────────────────────────────
export type { RuntimeModule, ModuleContext, ModuleInferenceRequest, ModuleInferenceResult, ModuleOperationRequest, ModuleTaskRegistrar, TaskHandler, TaskResult } from './types.js';
export type { ResourceLimits, ResourceSnapshot, ResourceCategory } from './resource-meter.js';

// ─── Resource Meter ───────────────────────────────────────────────────────────
export { ResourceMeter, DEFAULT_LIMITS } from './resource-meter.js';

// ─── Compiler ─────────────────────────────────────────────────────────────────
export { compileModule } from './compiler.js';

// ─── Loader ───────────────────────────────────────────────────────────────────
export { ModuleLoader } from './loader.js';

// ─── Tools ────────────────────────────────────────────────────────────────────
export { createModuleTools } from './tools.js';
