/**
 * src/modules/types.ts
 *
 * Module interface contracts for the Eta module system.
 *
 * Every dynamically-loadable module must export a default object that
 * conforms to RuntimeModule. The loader calls init() at load time and
 * dispose() at unload time. The rest is up to the module.
 *
 * Design:
 * - ModuleContext is the module's entire API surface to the runtime
 * - RuntimeModule lifecycle is strictly init → dispose (no partial states)
 * - dispose() must never throw — errors are caught and logged by the loader
 */

import type { EventBus } from '../core/event-bus.js';
import type { ToolRegistry } from '../tools/index.js';
import type { SessionManager } from '../sessions/index.js';
import type { ResourceMeter } from './resource-meter.js';

// ─── Module Context ───────────────────────────────────────────────────────────

/**
 * Context passed to module init() — the module's API surface to the runtime.
 *
 * Modules receive bus, tools, and sessions. They should use the moduleId field
 * as the `source` parameter for any events they emit, so audit logs can trace
 * which module produced which event.
 *
 * The resources meter provides metered access to external operations (exec,
 * HTTP, messages) with fatigue-based throttling. Modules should prefer
 * ctx.resources.exec() over raw execSync(), etc.
 */
export interface ModuleContext {
  bus: EventBus;
  tools: ToolRegistry;
  sessions: SessionManager;
  /** The module's own ID — for use in event source fields and tool descriptions */
  moduleId: string;
  /** Resource meter — metered access to exec, HTTP, messages with fatigue tracking */
  resources: ResourceMeter;
}

// ─── Runtime Module ───────────────────────────────────────────────────────────

/**
 * Every loadable module must export this interface as its default export.
 *
 * The init/dispose lifecycle is the only contract between the module system
 * and the module code. Modules are responsible for their own cleanup —
 * if dispose() fails to remove handlers, the loader will forcibly clean up
 * any subscriptions it tracked via the subscription-tracking wrapper.
 *
 * Example minimal module:
 * ```typescript
 * import type { RuntimeModule, ModuleContext } from '../src/modules/types.js';
 *
 * let unsub: () => void;
 *
 * const myModule: RuntimeModule = {
 *   id: 'my-module',
 *   description: 'Does something useful',
 *   async init(ctx: ModuleContext) {
 *     unsub = ctx.bus.subscribe(SomeEvent, (e) => { ... });
 *   },
 *   async dispose() {
 *     unsub?.();
 *   },
 * };
 *
 * export default myModule;
 * ```
 */
export interface RuntimeModule {
  /** Unique module identifier — must match the id used to load it */
  id: string;
  /** Human-readable description shown in module listings */
  description?: string;
  /** Called once after import — register event handlers, tools, etc. */
  init(ctx: ModuleContext): Promise<void>;
  /** Called before unload — clean up all registrations. Must not throw. */
  dispose(): Promise<void>;
}
