/**
 * src/channels/mesh/task-registry.ts
 *
 * TaskRegistry — Named task handlers for cross-runtime dispatch.
 *
 * The PhoenixSector pattern: don't serialize closures across the wire.
 * Serialize an operation descriptor (taskType + args) and resolve the
 * handler locally on the receiving side. Same as SerializationRegistry
 * + MutatorChannel in PhoenixSector's networking layer.
 *
 * Service handlers (boot-time, from config) and module handlers (runtime,
 * from loaded modules) are stored in separate namespaces but resolved
 * through a single lookup path: module handlers → service handlers → null.
 *
 * Module handlers take priority so hot-loaded modules can override or
 * extend service behavior without restarting.
 */

// ─── Types ────────────────────────────────────────────────────────────────────

/**
 * Result from a task handler.
 * Matches the existing ServiceResult shape for backward compat.
 */
export interface TaskResult {
  result: unknown;
  durationMs: number;
}

/**
 * A task handler function. Receives the task type (for handlers
 * registered against multiple types) and serializable params.
 */
export type TaskHandler = (
  taskType: string,
  params: Record<string, unknown>,
) => Promise<TaskResult>;

/**
 * Registration metadata stored alongside the handler.
 */
interface TaskRegistration {
  taskType: string;
  handler: TaskHandler;
  /** Who registered this — module ID or 'service:<id>' */
  source: string;
  /** When this handler was registered */
  registeredAt: number;
}

// ─── Registry ─────────────────────────────────────────────────────────────────

export class TaskRegistry {
  /** Module-registered handlers (hot-loadable, higher priority) */
  private moduleHandlers = new Map<string, TaskRegistration>();
  /** Service handlers (boot-time, from config, lower priority) */
  private serviceHandlers = new Map<string, TaskRegistration>();

  // ── Registration ──────────────────────────────────────────────────────────

  /**
   * Register a module task handler.
   * Returns an unsubscribe function (for loader cleanup tracking).
   */
  registerModule(taskType: string, handler: TaskHandler, moduleId: string): () => void {
    if (this.moduleHandlers.has(taskType)) {
      const existing = this.moduleHandlers.get(taskType)!;
      console.warn(
        `[task-registry] module handler for '${taskType}' from '${moduleId}' ` +
        `replacing existing from '${existing.source}'`,
      );
    }
    this.moduleHandlers.set(taskType, {
      taskType,
      handler,
      source: moduleId,
      registeredAt: Date.now(),
    });
    console.log(`[task-registry] registered module handler: ${taskType} (${moduleId})`);
    return () => this.deregisterModule(taskType, moduleId);
  }

  /**
   * Deregister a module task handler. Only removes if the source matches.
   */
  deregisterModule(taskType: string, moduleId: string): void {
    const existing = this.moduleHandlers.get(taskType);
    if (existing && existing.source === moduleId) {
      this.moduleHandlers.delete(taskType);
      console.log(`[task-registry] deregistered module handler: ${taskType} (${moduleId})`);
    }
  }

  /**
   * Deregister ALL handlers from a specific module.
   * Called by the loader on forced cleanup / dispose.
   */
  deregisterAllFromModule(moduleId: string): number {
    let count = 0;
    for (const [taskType, reg] of this.moduleHandlers) {
      if (reg.source === moduleId) {
        this.moduleHandlers.delete(taskType);
        count++;
      }
    }
    if (count > 0) {
      console.log(`[task-registry] deregistered ${count} handler(s) from module '${moduleId}'`);
    }
    return count;
  }

  /**
   * Register a service handler (boot-time).
   */
  registerService(taskType: string, handler: TaskHandler, serviceId: string): void {
    this.serviceHandlers.set(taskType, {
      taskType,
      handler,
      source: `service:${serviceId}`,
      registeredAt: Date.now(),
    });
  }

  // ── Resolution ────────────────────────────────────────────────────────────

  /**
   * Resolve a handler for the given task type.
   * Module handlers take priority over service handlers.
   * Returns null if no handler is registered.
   */
  resolve(taskType: string): TaskRegistration | null {
    return this.moduleHandlers.get(taskType)
      ?? this.serviceHandlers.get(taskType)
      ?? null;
  }

  /**
   * Check if a handler exists for the given task type.
   */
  has(taskType: string): boolean {
    return this.moduleHandlers.has(taskType) || this.serviceHandlers.has(taskType);
  }

  // ── Introspection ─────────────────────────────────────────────────────────

  /**
   * List all registered task types with their source.
   */
  list(): Array<{ taskType: string; source: string; registeredAt: number }> {
    const entries: Array<{ taskType: string; source: string; registeredAt: number }> = [];

    // Module handlers first (higher priority)
    for (const reg of this.moduleHandlers.values()) {
      entries.push({ taskType: reg.taskType, source: reg.source, registeredAt: reg.registeredAt });
    }

    // Service handlers (only if not overridden by module)
    for (const reg of this.serviceHandlers.values()) {
      if (!this.moduleHandlers.has(reg.taskType)) {
        entries.push({ taskType: reg.taskType, source: reg.source, registeredAt: reg.registeredAt });
      }
    }

    return entries.sort((a, b) => a.taskType.localeCompare(b.taskType));
  }

  /**
   * Get count of registered handlers.
   */
  get size(): number {
    // Count unique task types (module overrides service)
    const types = new Set([
      ...this.moduleHandlers.keys(),
      ...this.serviceHandlers.keys(),
    ]);
    return types.size;
  }
}
