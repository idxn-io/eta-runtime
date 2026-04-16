/**
 * src/modules/loader.ts
 *
 * ModuleLoader — hot-load engine for dynamic TypeScript modules.
 *
 * Manages the entire module lifecycle: import → validate → init → track → dispose.
 *
 * Key design decisions:
 *
 * 1. JOURNAL-BEFORE-INIT — The module-load-journal entry is written BEFORE init()
 *    is called. If init() crashes the process, the watchdog sees the journal entry
 *    and quarantines the offending module. Writing after would leave the watchdog
 *    with nothing to go on.
 *
 * 2. SUBSCRIPTION TRACKING — The loader wraps the EventBus to intercept subscribe()
 *    calls during init(). All subscriptions made by a module are tracked. On
 *    dispose(), if the module's own dispose() doesn't clean up, the loader forcibly
 *    calls the unsubscribe functions it collected. This is the "scoped cleanup"
 *    contract.
 *
 * 3. INIT TIMEOUT — init() has a 30-second timeout. A module that hangs in init
 *    is not registered and an error is returned. The journal entry was already
 *    written, so the watchdog will quarantine it on the next crash.
 *
 * 4. V8 MODULE CACHE — ESM modules cannot be truly unloaded from Node.js's module
 *    cache. Once loaded, the module object stays in memory. dispose() must be
 *    sufficient to remove all side effects (event handlers, tool registrations, etc.)
 *    For reloading, append `?v=<timestamp>` to the URL to bypass the cache.
 *
 * 5. JOURNAL FORMAT — JSONL (one JSON object per line). Written with fs.appendFileSync
 *    for crash safety — each line is an atomic write.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import type { EventBus, Unsubscribe } from '../core/event-bus.js';
import type { EventClass, EventHandler } from '../core/event-bus.js';
import type { BaseEvent } from '../core/events.js';
import { ModuleLoadedEvent, ModuleUnloadedEvent } from '../core/event-types.js';
import type { ToolRegistry } from '../tools/index.js';
import type { SessionManager } from '../sessions/index.js';
import type { RuntimeModule, ModuleContext, ModuleTaskRegistrar, ModuleInferenceRequest, ModuleInferenceResult, ModuleOperationRequest } from './types.js';
import { ResourceMeter } from './resource-meter.js';
import type { ModuleLoadJournalEntry, ModuleManifest } from '../watchdog/types.js';
import type { TaskRegistry } from '../channels/mesh/task-registry.js';
import type { OperationExecutor } from '../operations/index.js';
import type { OperationResult } from '../operations/types.js';

/**
 * Inference function signature matching ModuleContext.infer.
 * Provided by boot.ts as a wrapper around ModelRouter.route().
 */
export type ModuleInferFn = (request: ModuleInferenceRequest) => Promise<ModuleInferenceResult>;
import {
  readManifest,
  writeManifest,
  quarantineModule,
  getActiveModules,
} from '../watchdog/manifest.js';

const INIT_TIMEOUT_MS = 30_000;

// ─── Internal tracking ─────────────────────────────────────────────────────────

interface LoadedModuleRecord {
  module: RuntimeModule;
  loadedAt: number;
  /** Unsubscribe functions collected during init() — for forced cleanup */
  unsubscribers: Unsubscribe[];
}

// ─── ModuleLoader ─────────────────────────────────────────────────────────────

export class ModuleLoader {
  private readonly loaded = new Map<string, LoadedModuleRecord>();

  /**
   * Operation executor — late-bound because the executor is created after
   * the ModuleLoader in the boot sequence. Modules loaded before setExecutor()
   * get a ctx.submit() that throws with a helpful error.
   */
  private executor: OperationExecutor | null = null;

  constructor(
    /** Base directory for module source/dist subdirectories */
    private readonly modulesDir: string,
    private readonly bus: EventBus,
    private readonly tools: ToolRegistry,
    private readonly sessions: SessionManager,
    /** Path to the JSONL module-load-journal file */
    private readonly journalPath: string,
    /** Path to the module manifest JSON file */
    private readonly manifestPath: string,
    /** Optional task registry for cross-runtime task dispatch */
    private readonly taskRegistry?: TaskRegistry,
    /** Optional inference function for subjective task handlers */
    private readonly inferFn?: ModuleInferFn,
  ) {}

  /**
   * Set the operation executor (called after boot creates the executor).
   * Modules loaded after this call get a working ctx.submit().
   * Modules loaded before still work — their submit() closure captures
   * `this.executor` by reference, so it becomes available once set.
   */
  setExecutor(executor: OperationExecutor): void {
    this.executor = executor;
  }

  // ─── load() ─────────────────────────────────────────────────────────────────

  /**
   * Load a compiled module from its .mjs path.
   *
   * Steps:
   *   1. Check for duplicate ID
   *   2. Write journal entry (BEFORE import/init — watchdog safety)
   *   3. Dynamic import() with cache-busting query string
   *   4. Validate default export
   *   5. Create subscription-tracking context
   *   6. Call init() with 30s timeout
   *   7. Update manifest to 'active'
   *   8. Emit ModuleLoadedEvent
   *   9. Track in internal map
   *
   * @param moduleId       Identifier for this module (must match module.id)
   * @param compiledPath   Absolute path to the .mjs file
   */
  async load(moduleId: string, compiledPath: string): Promise<void> {
    // Step 1: Reject duplicate loads (caller should unload first for reload)
    if (this.loaded.has(moduleId)) {
      throw new Error(`[ModuleLoader] Module '${moduleId}' is already loaded. Unload it first.`);
    }

    // Step 2: Write journal entry BEFORE anything else — this is the watchdog signal.
    // If the process crashes in init(), the watchdog sees this entry and quarantines.
    this.appendJournal({
      moduleId,
      timestamp: Date.now(),
      action: 'load',
      source: compiledPath,
    });

    // Step 3: Dynamic import with cache-busting query string.
    // Node.js ESM module cache is keyed by URL; appending ?v=<ts> forces a fresh load.
    let raw: unknown;
    try {
      raw = await import(`file://${compiledPath}?v=${Date.now()}`);
    } catch (err) {
      this.quarantine(moduleId, compiledPath, `Import failed: ${String(err)}`);
      throw new Error(`[ModuleLoader] Failed to import '${compiledPath}': ${String(err)}`);
    }

    // Step 4: Validate the default export (throws on invalid modules)
    const mod = await this.validateAndExtract(moduleId, compiledPath, raw);

    // Step 5: Build a subscription-tracking bus wrapper for this module
    const unsubscribers: Unsubscribe[] = [];
    const trackingBus = this.createTrackingBus(unsubscribers);

    const resourceMeter = new ResourceMeter(moduleId, undefined, this.bus);

    // Build module-scoped task registrar. Registrations are tracked
    // in unsubscribers so they get cleaned up on forced dispose.
    const taskRegistrar: ModuleTaskRegistrar = this.createModuleTaskRegistrar(
      moduleId,
      unsubscribers,
    );

    const ctx: ModuleContext = {
      bus: trackingBus,
      tools: this.tools,
      sessions: this.sessions,
      moduleId,
      resources: resourceMeter,
      tasks: taskRegistrar,
      infer: this.inferFn ?? (async () => {
        throw new Error(
          `Module '${moduleId}' called ctx.infer() but no inference function is available. ` +
          `This usually means the ModelRouter was not passed to the ModuleLoader at boot time.`,
        );
      }),
      // Late-bound: closure captures `this.executor` by reference.
      // If setExecutor() hasn't been called yet, the closure reads null and throws.
      // Once set, all modules get a working submit() even if loaded before the executor.
      submit: async (request: ModuleOperationRequest): Promise<OperationResult> => {
        if (!this.executor) {
          throw new Error(
            `Module '${moduleId}' called ctx.submit() but the executor is not available yet. ` +
            `This usually means the executor hasn't been created during boot.`,
          );
        }
        return this.executor.submit({
          source: 'module',
          label: `${moduleId}:${request.label}`,
          session: request.session,
          message: request.message,
          model: request.model,
          tools: request.tools,
          priority: request.priority,
          delivery: request.delivery,
          cleanup: request.cleanup,
          timeoutSeconds: request.timeoutSeconds ?? 300,
          streaming: false, // Modules don't stream
          metadata: { ...request.metadata, moduleId },
        });
      },
    };

    // Step 6: Call init() with a 30-second timeout
    const initPromise = mod.init(ctx);
    const timeoutPromise = new Promise<never>((_, reject) => {
      const timer = setTimeout(() => {
        reject(new Error(`[ModuleLoader] init() timed out after ${INIT_TIMEOUT_MS}ms`));
      }, INIT_TIMEOUT_MS);
      timer.unref();
    });

    try {
      await Promise.race([initPromise, timeoutPromise]);
    } catch (err) {
      // init() failed or timed out — quarantine and clean up any subscriptions made
      for (const unsub of unsubscribers) {
        try { unsub(); } catch { /* ignore cleanup errors */ }
      }
      this.quarantine(moduleId, compiledPath, `init() failed: ${String(err)}`);
      throw new Error(`[ModuleLoader] Module '${moduleId}' init() failed: ${String(err)}`);
    }

    // Step 7: Update manifest to 'active'
    const manifest = readManifest(this.manifestPath);
    manifest.modules[moduleId] = {
      id: moduleId,
      source: compiledPath,
      state: 'active',
      loadedAt: Date.now(),
    };
    writeManifest(this.manifestPath, manifest);

    // Step 8: Emit ModuleLoadedEvent for observability
    // Session key is '' for system-level events with no associated session
    this.bus.emitSync(new ModuleLoadedEvent(moduleId, compiledPath, '', 'module-loader'));

    // Step 9: Track in internal map
    this.loaded.set(moduleId, {
      module: mod,
      loadedAt: Date.now(),
      unsubscribers,
    });

    console.log(`[ModuleLoader] Loaded module '${moduleId}' from ${compiledPath}`);
  }

  // ─── unload() ───────────────────────────────────────────────────────────────

  /**
   * Shared resource-cleanup path for both user-initiated unload and
   * runtime-shutdown disposal. Does NOT touch the manifest — manifest state
   * represents *user intent*, which is only changed by explicit unload().
   *
   * Steps:
   *   1. Call dispose() — catch and log errors, never throw
   *   2. Forcibly unsubscribe any tracked subscriptions not cleaned up by dispose()
   *   3. Deregister any task handlers
   *   4. Append journal entry
   *   5. Emit ModuleUnloadedEvent
   *   6. Remove from internal tracking
   *
   * @returns true if the module was found and cleaned up, false if unknown
   */
  private async cleanup(moduleId: string, reason: string): Promise<boolean> {
    const record = this.loaded.get(moduleId);
    if (record === undefined) {
      return false;
    }

    // Step 1: Call dispose() with full error isolation
    try {
      await record.module.dispose();
    } catch (err) {
      console.error(`[ModuleLoader] dispose() error in module '${moduleId}' (continuing):`, err);
    }

    // Step 2: Forcibly clean up any subscriptions the module left behind
    for (const unsub of record.unsubscribers) {
      try { unsub(); } catch { /* ignore cleanup errors */ }
    }
    // Step 3: Also clean up any task handlers (belt and suspenders — unsub above should cover it,
    // but deregisterAllFromModule catches any handlers registered outside the tracking proxy)
    if (this.taskRegistry) {
      this.taskRegistry.deregisterAllFromModule(moduleId);
    }

    // Step 4: Append journal entry
    this.appendJournal({
      moduleId,
      timestamp: Date.now(),
      action: 'unload',
      source: record.module.id,
    });

    // Step 5: Emit ModuleUnloadedEvent
    this.bus.emitSync(new ModuleUnloadedEvent(moduleId, reason, '', 'module-loader'));

    // Step 6: Remove from internal tracking
    this.loaded.delete(moduleId);

    return true;
  }

  /**
   * Unload a running module. User-initiated — persists 'disabled' state to the
   * manifest so the module is NOT restored on next boot. This is the counterpart
   * to `load()` for the public API.
   *
   * For runtime-shutdown disposal that should preserve "active" state in the
   * manifest (so modules auto-restore on next boot), use `disposeAll()`.
   *
   * @param moduleId  ID of the module to unload
   * @param reason    Human-readable reason for unloading (for audit log)
   */
  async unload(moduleId: string, reason: string): Promise<void> {
    if (!this.loaded.has(moduleId)) {
      throw new Error(`[ModuleLoader] Module '${moduleId}' is not loaded.`);
    }

    await this.cleanup(moduleId, reason);

    // Persist user intent: mark this module 'disabled' in the manifest so it
    // won't be restored on next boot. This is what distinguishes unload from
    // shutdown-disposal.
    try {
      const manifest = readManifest(this.manifestPath);
      if (manifest.modules[moduleId]) {
        manifest.modules[moduleId] = {
          ...manifest.modules[moduleId],
          state: 'disabled',
        };
        writeManifest(this.manifestPath, manifest);
      }
    } catch (err) {
      // Non-fatal — manifest write failure doesn't stop unload
      console.warn(`[ModuleLoader] Failed to update manifest on unload of '${moduleId}':`, err);
    }

    console.log(`[ModuleLoader] Unloaded module '${moduleId}' (reason: ${reason})`);
  }

  // ─── list() ─────────────────────────────────────────────────────────────────

  /**
   * List currently loaded modules with their metadata.
   */
  list(): Array<{ id: string; description?: string; loadedAt: number }> {
    return [...this.loaded.entries()].map(([id, record]) => ({
      id,
      description: record.module.description,
      loadedAt: record.loadedAt,
    }));
  }

  // ─── loadFromManifest() ──────────────────────────────────────────────────────

  /**
   * Boot-time: load all 'active' modules from manifest.
   *
   * Skips quarantined and disabled modules. On failure to load an active module,
   * quarantines it and continues — a bad module must not prevent boot.
   */
  async loadFromManifest(): Promise<void> {
    let manifest: ModuleManifest;
    try {
      manifest = readManifest(this.manifestPath);
    } catch (err) {
      console.warn(`[ModuleLoader] Could not read manifest at '${this.manifestPath}': ${String(err)}`);
      return;
    }

    const active = getActiveModules(manifest);
    if (active.length === 0) {
      console.log('[ModuleLoader] No active modules in manifest — nothing to restore');
      return;
    }

    console.log(`[ModuleLoader] Restoring ${active.length} active module(s) from manifest`);

    for (const entry of active) {
      try {
        await this.load(entry.id, entry.source);
        console.log(`[ModuleLoader] Restored module '${entry.id}'`);
      } catch (err) {
        // load() already quarantined the module internally; just log and continue
        console.error(`[ModuleLoader] Failed to restore module '${entry.id}' — quarantined:`, err);
      }
    }
  }

  // ─── disposeAll() ────────────────────────────────────────────────────────────

  /**
   * Dispose all loaded modules. Called during agent shutdown.
   *
   * Unlike `unload()`, this does NOT mutate the manifest — modules that were
   * active at shutdown remain 'active' in the manifest so they are auto-restored
   * on next boot via `loadFromManifest()`. The manifest represents user intent,
   * not runtime presence; shutdown is not an expression of intent.
   *
   * Errors are caught per-module — one bad dispose() doesn't skip others.
   */
  async disposeAll(): Promise<void> {
    const moduleIds = [...this.loaded.keys()];
    for (const moduleId of moduleIds) {
      try {
        await this.cleanup(moduleId, 'runtime shutdown');
      } catch (err) {
        console.error(`[ModuleLoader] Error during shutdown dispose of '${moduleId}':`, err);
      }
    }
  }

  // ─── Private helpers ─────────────────────────────────────────────────────────

  /**
   * Validate a raw dynamic import result, extract the default export,
   * and check that the module id matches the requested moduleId.
   * Quarantines the module on any failure.
   */
  private async validateAndExtract(
    moduleId: string,
    compiledPath: string,
    raw: unknown,
  ): Promise<RuntimeModule> {
    try {
      const mod = this.validateDefaultExport(moduleId, raw);

      if (mod.id !== moduleId) {
        const reason = `Module id mismatch: expected '${moduleId}', got '${mod.id}'`;
        this.quarantine(moduleId, compiledPath, reason);
        throw new Error(`[ModuleLoader] ${reason}`);
      }

      return mod;
    } catch (err) {
      // Quarantine if not already done by the id-mismatch branch above
      const manifest = readManifest(this.manifestPath);
      if (!manifest.modules[moduleId] || manifest.modules[moduleId].state !== 'quarantined') {
        this.quarantine(moduleId, compiledPath, `Validation failed: ${String(err)}`);
      }
      throw err;
    }
  }

  /**
   * Validate that a dynamic import's default export is a RuntimeModule.
   * Throws a descriptive error on validation failure.
   */
  private validateDefaultExport(moduleId: string, raw: unknown): RuntimeModule {
    if (
      raw === null ||
      typeof raw !== 'object' ||
      !('default' in raw)
    ) {
      throw new Error(`[ModuleLoader] Module '${moduleId}' has no default export`);
    }

    const def = (raw as Record<string, unknown>)['default'];

    if (def === null || typeof def !== 'object') {
      throw new Error(`[ModuleLoader] Module '${moduleId}' default export is not an object`);
    }

    const obj = def as Record<string, unknown>;

    if (typeof obj['id'] !== 'string') {
      throw new Error(`[ModuleLoader] Module '${moduleId}' default export missing string 'id'`);
    }

    if (typeof obj['init'] !== 'function') {
      throw new Error(`[ModuleLoader] Module '${moduleId}' default export missing 'init' function`);
    }

    if (typeof obj['dispose'] !== 'function') {
      throw new Error(`[ModuleLoader] Module '${moduleId}' default export missing 'dispose' function`);
    }

    return def as RuntimeModule;
  }

  /**
   * Create a module-scoped task registrar backed by the TaskRegistry.
   * Task registrations are tracked in the unsubscribers array for forced cleanup.
   * If no TaskRegistry is available (mesh not configured), returns a no-op registrar.
   */
  private createModuleTaskRegistrar(
    moduleId: string,
    unsubscribers: Unsubscribe[],
  ): ModuleTaskRegistrar {
    const registry = this.taskRegistry;

    if (!registry) {
      // No mesh / no task registry — provide a no-op registrar that warns
      return {
        register(taskType) {
          console.warn(
            `[ModuleLoader] Module '${moduleId}' tried to register task '${taskType}' ` +
            `but no TaskRegistry is available (mesh not configured)`,
          );
          return () => {};
        },
        deregister() {},
      };
    }

    return {
      register(taskType, handler) {
        const unsub = registry.registerModule(taskType, handler, moduleId);
        unsubscribers.push(unsub);
        return unsub;
      },
      deregister(taskType) {
        registry.deregisterModule(taskType, moduleId);
      },
    };
  }

  /**
   * Create a subscription-tracking proxy around the EventBus.
   *
   * The returned object looks like an EventBus but intercepts subscribe() calls
   * to record the returned Unsubscribe functions. On module unload, these are
   * called to clean up any subscriptions the module's dispose() may have missed.
   *
   * Only subscribe() is overridden; all other methods delegate to the real bus.
   */
  private createTrackingBus(unsubscribers: Unsubscribe[]): EventBus {
    const realBus = this.bus;

    // We build a proxy object rather than subclassing, because EventBus is a
    // concrete class and we want all other methods to use the real bus directly.
    return {
      subscribe<T extends BaseEvent>(
        eventClass: EventClass<T>,
        handler: EventHandler<T>,
        priority?: number,
        sessionKey?: string,
      ): Unsubscribe {
        const unsub = realBus.subscribe(eventClass, handler, priority, sessionKey);
        unsubscribers.push(unsub);
        return unsub;
      },
      subscribeAll(
        handler: EventHandler<BaseEvent>,
        priority?: number,
        sessionKey?: string,
      ): Unsubscribe {
        const unsub = realBus.subscribeAll(handler, priority, sessionKey);
        unsubscribers.push(unsub);
        return unsub;
      },
      emit: realBus.emit.bind(realBus),
      emitSync: realBus.emitSync.bind(realBus),
    } as unknown as EventBus;
  }

  /**
   * Append a single entry to the module-load-journal (JSONL format).
   * Uses appendFileSync for crash safety — each line is an atomic write.
   * Failure is non-fatal: the watchdog can cope with a missing journal.
   */
  private appendJournal(entry: ModuleLoadJournalEntry): void {
    try {
      fs.mkdirSync(path.dirname(this.journalPath), { recursive: true });
      fs.appendFileSync(this.journalPath, JSON.stringify(entry) + '\n', 'utf-8');
    } catch (err) {
      console.warn(`[ModuleLoader] Failed to write journal entry for '${entry.moduleId}':`, err);
    }
  }

  /**
   * Quarantine a module in the manifest.
   * Called when load() or init() fails — records why so the watchdog can use it.
   */
  private quarantine(moduleId: string, compiledPath: string, reason: string): void {
    try {
      // Ensure the manifest directory exists
      fs.mkdirSync(path.dirname(this.manifestPath), { recursive: true });
      // quarantineModule from manifest.ts handles read-modify-write atomically
      quarantineModule(this.manifestPath, moduleId, reason);
      // Also ensure the source path is set (quarantineModule preserves it from existing entry)
      const manifest = readManifest(this.manifestPath);
      if (manifest.modules[moduleId] && !manifest.modules[moduleId].source) {
        manifest.modules[moduleId].source = compiledPath;
        writeManifest(this.manifestPath, manifest);
      }
    } catch (err) {
      console.warn(`[ModuleLoader] Failed to quarantine module '${moduleId}':`, err);
    }
  }
}
