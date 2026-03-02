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
import type { TaskHandler, TaskResult } from '../channels/mesh/task-registry.js';

// ─── Module Inference ─────────────────────────────────────────────────────────

/**
 * Constrained inference request for module use.
 * Exposes model selection, messages, and tuning knobs — but NOT
 * runtime internals (signal, systemPromptTiers, tools).
 * Modules that need tool-calling should use the full agent loop, not direct inference.
 */
export interface ModuleInferenceRequest {
  /** Model identifier or alias (e.g. 'sonnet', 'haiku', 'opus') */
  model: string;
  /** Conversation messages */
  messages: Array<{ role: 'user' | 'assistant' | 'system'; content: string }>;
  /** System prompt */
  systemPrompt?: string;
  /** Max tokens to generate (default: 4096) */
  maxTokens?: number;
  /** Temperature (default: provider default) */
  temperature?: number;
}

/**
 * Inference result returned to modules.
 * Content + usage for cost awareness.
 */
export interface ModuleInferenceResult {
  /** Generated text */
  content: string;
  /** Actual model used (resolved from alias) */
  model: string;
  /** Token usage */
  usage: {
    inputTokens: number;
    outputTokens: number;
  };
}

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
/**
 * Module-scoped task registration handle.
 * Returned task registrations are auto-tracked for cleanup on dispose.
 */
export interface ModuleTaskRegistrar {
  /**
   * Register a handler for a mesh task type. Returns an unsubscribe function.
   * The handler will be called when a peer sends task.execute with this taskType.
   * Module handlers take priority over service handlers (boot-time config).
   *
   * Example:
   * ```typescript
   * ctx.tasks.register('steering-stats', async (taskType, params) => {
   *   return { result: engine.stats(), durationMs: 0 };
   * });
   * ```
   */
  register(taskType: string, handler: TaskHandler): () => void;
  /** Deregister a specific task type */
  deregister(taskType: string): void;
}

export interface ModuleContext {
  bus: EventBus;
  tools: ToolRegistry;
  sessions: SessionManager;
  /** The module's own ID — for use in event source fields and tool descriptions */
  moduleId: string;
  /** Resource meter — metered access to exec, HTTP, messages with fatigue tracking */
  resources: ResourceMeter;
  /** Task registry — register handlers for cross-runtime mesh task dispatch */
  tasks: ModuleTaskRegistrar;
  /**
   * Targeted inference — invoke the model router directly.
   * For subjective task handlers that need judgment/reasoning.
   * Constrained API surface: no tool-calling, no streaming, no abort signals.
   * The handler controls the prompt, model choice, and scope.
   */
  infer: (request: ModuleInferenceRequest) => Promise<ModuleInferenceResult>;
}

// Re-export task-registry types for module convenience
export type { TaskHandler, TaskResult };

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
