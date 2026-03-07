/**
 * src/modules/etcd-bridge.ts
 *
 * etcd ↔ Eta EventBus bridge module.
 *
 * Watches etcd key prefixes and injects changes into active sessions as
 * system events. Provides tools for agents to read/write shared state.
 *
 * Architecture:
 *   etcd watch stream → EtcdKeyChangedEvent → session context injection
 *
 * The bridge runs an etcd watch (via CLI long-poll since we avoid native
 * gRPC dependencies) and converts key changes into typed events on the
 * Eta event bus. Sessions can subscribe to specific prefixes.
 *
 * Config is read from the agent's config file under `etcd`:
 *   etcd:
 *     endpoints: ["http://127.0.0.1:2379"]
 *     watchPrefixes: ["/state/", "/messages/spiral/", "/library/"]
 *     injectToSessions: ["main:telegram:*"]  # glob patterns
 */

import { BaseEvent } from '../core/events.js';
import { MessageReceivedEvent } from '../core/event-types.js';
import type { RuntimeModule, ModuleContext } from './types.js';
import type { ToolResult, ToolContext } from '../tools/types.js';
import { execFile, spawn, ChildProcess } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

// ─── Events ───────────────────────────────────────────────────────────────────

/**
 * Emitted when an etcd key is created, updated, or deleted.
 * Subscribers can filter by prefix in their handler logic.
 */
export class EtcdKeyChangedEvent extends BaseEvent {
  static readonly eventName = 'EtcdKeyChanged';

  constructor(
    /** The full key path, e.g. "/state/experiment/status" */
    readonly key: string,
    /** New value (empty string on delete) */
    readonly value: string,
    /** Previous value if available */
    readonly prevValue: string | undefined,
    /** 'PUT' or 'DELETE' */
    readonly action: 'PUT' | 'DELETE',
    /** Which agent wrote this (from /agents/ metadata if available) */
    readonly author: string | undefined,
    source: string,
    sessionKey?: string,
  ) {
    super(source, sessionKey);
  }
}

// ─── Configuration ────────────────────────────────────────────────────────────

interface EtcdBridgeConfig {
  /** etcd endpoint URL */
  endpoint: string;
  /** etcdctl binary path */
  etcdctl: string;
  /** Key prefixes to watch */
  watchPrefixes: string[];
  /** Session key patterns to inject changes into */
  injectToSessions: string[];
  /** Prefixes that trigger session injection (others just emit events) */
  injectPrefixes: string[];
  /** Debounce rapid changes (ms) */
  debounceMs: number;
}

const DEFAULT_CONFIG: EtcdBridgeConfig = {
  endpoint: 'http://127.0.0.1:2379',
  etcdctl: process.env.HOME + '/.local/bin/etcdctl',
  watchPrefixes: ['/state/', '/messages/', '/library/', '/processed/'],
  injectToSessions: ['main:telegram:*'],
  injectPrefixes: ['/messages/', '/state/experiment/'],
  debounceMs: 500,
};

// ─── Bridge Implementation ────────────────────────────────────────────────────

class EtcdBridge {
  private ctx!: ModuleContext;
  private config: EtcdBridgeConfig = DEFAULT_CONFIG;
  private watchers: ChildProcess[] = [];
  private debounceTimers = new Map<string, NodeJS.Timeout>();
  private cleanupFns: Array<() => void> = [];

  async init(ctx: ModuleContext): Promise<void> {
    this.ctx = ctx;

    // Verify etcd is reachable
    try {
      await this.etcdGet('/agents/spiral/name');
    } catch (err) {
      console.warn(`[etcd-bridge] etcd not reachable at ${this.config.endpoint}, module will register tools but watches are disabled`);
      this.registerTools();
      return;
    }

    // Register tools for agent access
    this.registerTools();

    // Start watching configured prefixes
    for (const prefix of this.config.watchPrefixes) {
      this.startWatch(prefix);
    }

    // Subscribe to our own events for session injection
    const unsub1 = ctx.bus.subscribe(
      EtcdKeyChangedEvent,
      (event) => this.handleKeyChange(event),
      40, // slightly higher priority than default
    );
    this.cleanupFns.push(unsub1);

    // Track active sessions by observing inbound messages
    const unsub2 = ctx.bus.subscribe(
      MessageReceivedEvent,
      (event) => {
        if (event.sessionKey && event.source !== 'etcd-bridge') {
          this.knownSessions.add(event.sessionKey);
        }
      },
      90, // low priority — just observing
    );
    this.cleanupFns.push(unsub2);

    console.log(`[etcd-bridge] initialized — watching ${this.config.watchPrefixes.length} prefixes`);
  }

  async dispose(): Promise<void> {
    // Kill all watch processes
    for (const proc of this.watchers) {
      try { proc.kill('SIGTERM'); } catch { /* already dead */ }
    }
    this.watchers = [];

    // Clear debounce timers
    this.debounceTimers.forEach((timer) => clearTimeout(timer));
    this.debounceTimers.clear();

    // Unsubscribe event handlers
    for (const fn of this.cleanupFns) {
      try { fn(); } catch { /* ignore */ }
    }
    this.cleanupFns = [];

    console.log('[etcd-bridge] disposed');
  }

  // ─── etcd Operations ────────────────────────────────────────────────────────

  private async etcdGet(key: string): Promise<string | null> {
    try {
      const { stdout } = await execFileAsync(this.config.etcdctl, [
        '--endpoints', this.config.endpoint,
        'get', key, '--print-value-only',
      ], { timeout: 5000, env: { ...process.env, ETCDCTL_API: '3' } });
      const val = stdout.trim();
      return val || null;
    } catch {
      return null;
    }
  }

  private async etcdPut(key: string, value: string): Promise<boolean> {
    try {
      await execFileAsync(this.config.etcdctl, [
        '--endpoints', this.config.endpoint,
        'put', key, value,
      ], { timeout: 5000, env: { ...process.env, ETCDCTL_API: '3' } });
      return true;
    } catch (err) {
      console.error(`[etcd-bridge] put failed for ${key}:`, err);
      return false;
    }
  }

  private async etcdDel(key: string): Promise<boolean> {
    try {
      await execFileAsync(this.config.etcdctl, [
        '--endpoints', this.config.endpoint,
        'del', key,
      ], { timeout: 5000, env: { ...process.env, ETCDCTL_API: '3' } });
      return true;
    } catch (err) {
      console.error(`[etcd-bridge] delete failed for ${key}:`, err);
      return false;
    }
  }

  private async etcdList(prefix: string): Promise<string[]> {
    try {
      const { stdout } = await execFileAsync(this.config.etcdctl, [
        '--endpoints', this.config.endpoint,
        'get', prefix, '--prefix', '--keys-only',
      ], { timeout: 5000, env: { ...process.env, ETCDCTL_API: '3' } });
      return stdout.trim().split('\n').filter(Boolean);
    } catch {
      return [];
    }
  }

  // ─── Watch ──────────────────────────────────────────────────────────────────

  private startWatch(prefix: string): void {
    const proc = spawn(this.config.etcdctl, [
      '--endpoints', this.config.endpoint,
      'watch', prefix, '--prefix',
    ], {
      env: { ...process.env, ETCDCTL_API: '3' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    let currentAction: string | null = null;
    let currentKey: string | null = null;
    let buffer = '';

    proc.stdout!.on('data', (chunk: Buffer) => {
      buffer += chunk.toString();
      const lines = buffer.split('\n');
      buffer = lines.pop() ?? ''; // keep incomplete last line

      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) continue;

        if (trimmed === 'PUT' || trimmed === 'DELETE') {
          currentAction = trimmed;
          currentKey = null;
        } else if (currentAction && !currentKey) {
          currentKey = trimmed;
        } else if (currentAction && currentKey) {
          // We have action + key + value (value line)
          const value = trimmed;
          this.onKeyChange(
            currentKey,
            value,
            currentAction as 'PUT' | 'DELETE',
          );
          currentAction = null;
          currentKey = null;
        }
      }
    });

    proc.stderr!.on('data', (chunk: Buffer) => {
      const msg = chunk.toString().trim();
      if (msg) console.warn(`[etcd-bridge] watch stderr (${prefix}): ${msg}`);
    });

    proc.on('exit', (code) => {
      console.warn(`[etcd-bridge] watch process for ${prefix} exited with code ${code}`);
      // Respawn after delay if module is still active
      const idx = this.watchers.indexOf(proc);
      if (idx !== -1) {
        this.watchers.splice(idx, 1);
        setTimeout(() => {
          if (this.watchers.length >= 0) { // module still alive
            console.log(`[etcd-bridge] respawning watch for ${prefix}`);
            this.startWatch(prefix);
          }
        }, 5000);
      }
    });

    this.watchers.push(proc);
  }

  private onKeyChange(key: string, value: string, action: 'PUT' | 'DELETE'): void {
    // Debounce rapid changes to the same key
    const existing = this.debounceTimers.get(key);
    if (existing) clearTimeout(existing);

    const timer = setTimeout(() => {
      this.debounceTimers.delete(key);

      const event = new EtcdKeyChangedEvent(
        key,
        value,
        undefined, // prev value not available from watch output
        action,
        undefined, // author detection could be added later
        'etcd-bridge',
      );

      this.ctx.bus.emitSync(event);
    }, this.config.debounceMs);

    this.debounceTimers.set(key, timer);
  }

  // ─── Session Injection ──────────────────────────────────────────────────────

  /** Session keys we've seen via events — tracks active sessions for injection */
  private knownSessions = new Set<string>();

  private handleKeyChange(event: EtcdKeyChangedEvent): void {
    // Only inject for configured prefixes
    const shouldInject = this.config.injectPrefixes.some(
      (prefix) => event.key.startsWith(prefix),
    );
    if (!shouldInject) return;

    // Format the injection message
    const msg = this.formatInjection(event);

    // Inject into matching sessions via MessageReceivedEvent on the bus.
    // This follows the same pattern as heartbeat/scheduler injection —
    // emit a synthetic inbound message that the session handler picks up.
    const sessions = Array.from(this.knownSessions);
    for (const sessionKey of sessions) {
      const matches = this.config.injectToSessions.some(
        (pattern) => this.matchesPattern(sessionKey, pattern),
      );
      if (!matches) continue;

      try {
        const injectEvent = new MessageReceivedEvent(
          'etcd',        // channel
          'system',      // userId
          msg,           // content
          undefined,     // media
          undefined,     // replyTo
          'etcd-bridge', // source
          sessionKey,
        );
        // Mark as passive so it doesn't trigger an inference turn —
        // the context is available if referenced but doesn't interrupt.
        injectEvent.passive = true;
        this.ctx.bus.emitSync(injectEvent);
      } catch {
        // Injection is best-effort
      }
    }
  }

  private formatInjection(event: EtcdKeyChangedEvent): string {
    const parts = event.key.split('/').filter(Boolean);
    const category = parts[0] ?? 'unknown';

    if (category === 'messages') {
      // Direct message from another agent
      const agent = parts[1] ?? 'unknown';
      return `[etcd] Message from ${agent}: ${event.value}`;
    }

    if (category === 'state' && parts[1] === 'experiment') {
      // Experiment status update
      return `[etcd] Experiment update — ${parts.slice(2).join('/')}: ${event.value}`;
    }

    if (category === 'processed') {
      // Processed attachment ready
      return `[etcd] Processed attachment ${parts[1]}: ${event.value}`;
    }

    // Generic
    return `[etcd] ${event.action} ${event.key} = ${event.value}`;
  }

  private matchesPattern(sessionKey: string, pattern: string): boolean {
    if (pattern === '*') return true;
    if (pattern.endsWith('*')) {
      return sessionKey.startsWith(pattern.slice(0, -1));
    }
    return sessionKey === pattern;
  }

  // ─── Tools ──────────────────────────────────────────────────────────────────

  private registerTools(): void {
    // shared_kv_get — Read a key from shared state
    this.ctx.tools.register({
      name: 'shared_kv_get',
      description: 'Get a value from the shared agent key-value store (etcd). Use for reading credentials, state, library entries, or messages from other agents.',
      parameters: {
        type: 'object',
        properties: {
          key: {
            type: 'string',
            description: 'Key path, e.g. "/creds/runpod/host" or "/library/concepts/lateral-inhibition"',
          },
        },
        required: ['key'],
      },
      handler: async (params: Record<string, unknown>, _ctx: ToolContext): Promise<ToolResult> => {
        const key = params.key as string;
        const value = await this.etcdGet(key);
        return value !== null
          ? { status: 'success', data: { key, value } }
          : { status: 'error', error: `Key not found: ${key}` };
      },
    });

    // shared_kv_set — Write a key to shared state
    this.ctx.tools.register({
      name: 'shared_kv_set',
      description: 'Set a value in the shared agent key-value store (etcd). Use for updating state, writing messages to other agents, or registering library entries.',
      parameters: {
        type: 'object',
        properties: {
          key: {
            type: 'string',
            description: 'Key path, e.g. "/state/experiment/status"',
          },
          value: {
            type: 'string',
            description: 'Value to store (plain string or JSON)',
          },
        },
        required: ['key', 'value'],
      },
      handler: async (params: Record<string, unknown>, _ctx: ToolContext): Promise<ToolResult> => {
        const key = params.key as string;
        const value = params.value as string;
        const ok = await this.etcdPut(key, value);
        return ok
          ? { status: 'success', data: { key, written: true } }
          : { status: 'error', error: `Failed to write key: ${key}` };
      },
    });

    // shared_kv_list — List keys under a prefix
    this.ctx.tools.register({
      name: 'shared_kv_list',
      description: 'List all keys under a prefix in the shared agent key-value store. Use for browsing credentials, library entries, or discovering what the other agent has written.',
      parameters: {
        type: 'object',
        properties: {
          prefix: {
            type: 'string',
            description: 'Key prefix, e.g. "/creds/" or "/library/"',
          },
        },
        required: ['prefix'],
      },
      handler: async (params: Record<string, unknown>, _ctx: ToolContext): Promise<ToolResult> => {
        const prefix = params.prefix as string;
        const keys = await this.etcdList(prefix);
        return { status: 'success', data: { prefix, keys, count: keys.length } };
      },
    });

    // shared_kv_delete — Delete a key
    this.ctx.tools.register({
      name: 'shared_kv_delete',
      description: 'Delete a key from the shared agent key-value store.',
      parameters: {
        type: 'object',
        properties: {
          key: {
            type: 'string',
            description: 'Key path to delete',
          },
        },
        required: ['key'],
      },
      handler: async (params: Record<string, unknown>, _ctx: ToolContext): Promise<ToolResult> => {
        const key = params.key as string;
        const ok = await this.etcdDel(key);
        return ok
          ? { status: 'success', data: { key, deleted: true } }
          : { status: 'error', error: `Failed to delete key: ${key}` };
      },
    });
  }
}

// ─── Module Export ─────────────────────────────────────────────────────────────

const bridge = new EtcdBridge();

const etcdBridgeModule: RuntimeModule = {
  id: 'etcd-bridge',
  description: 'Shared agent state bridge — watches etcd keys and injects changes into sessions. Provides shared_kv_get/set/list/delete tools.',
  async init(ctx: ModuleContext) {
    await bridge.init(ctx);
  },
  async dispose() {
    await bridge.dispose();
  },
};

export default etcdBridgeModule;
