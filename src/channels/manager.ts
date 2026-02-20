/**
 * src/channels/manager.ts
 *
 * ChannelManager — owns the lifecycle of all channel plugins.
 *
 * Responsibilities:
 * - Start channels at boot (tolerating non-fatal failures)
 * - Track which channels are live, which failed, and why
 * - Provide restart(channelId) to stop→recreate→start a channel
 * - Maintain the channelActionsMap (live reference shared with message tool)
 * - Surface channel failures for injection into the agent's system prompt
 *
 * Design:
 * - The manager holds the ChannelConfig array from boot so it can recreate
 *   plugins from config on restart (not just re-start the old instance).
 * - The createPlugin function is injected to avoid importing channel
 *   constructors directly (keeps the dependency direction clean).
 * - The channelActionsMap is mutated in place — the message tool captures
 *   it by reference at boot time, so updates are immediately visible.
 */

import type { EventBus } from '../core/event-bus.js';
import type { ChannelPlugin, ChannelActions } from './types.js';

// ─── Types ────────────────────────────────────────────────────────────────────

/** Minimal channel config shape — compatible with runtime's ChannelConfig */
export interface ChannelConfig {
  type: string;
  enabled?: boolean;
  [key: string]: unknown;
}

export interface ChannelFailure {
  channelId: string;
  error: string;
  timestamp: number;
  config: ChannelConfig;
}

export interface ChannelStatus {
  id: string;
  state: 'running' | 'failed' | 'stopped';
  error?: string;
  failedAt?: number;
}

export type PluginFactory = (config: ChannelConfig) => ChannelPlugin | null;

// ─── ChannelManager ───────────────────────────────────────────────────────────

export class ChannelManager {
  /** Live channel plugins (keyed by channel id) */
  private readonly live = new Map<string, ChannelPlugin>();

  /** Failed channels with error details */
  private readonly failed = new Map<string, ChannelFailure>();

  /** Original configs keyed by channel type (for recreation on restart) */
  private readonly configs = new Map<string, ChannelConfig>();

  /** Primary channel IDs — failure is fatal during initial boot */
  private readonly primaryChannels: Set<string>;

  constructor(
    private readonly bus: EventBus,
    private readonly channelActionsMap: Map<string, ChannelActions>,
    private readonly createPlugin: PluginFactory,
    primaryChannels: string[] = ['telegram'],
  ) {
    this.primaryChannels = new Set(primaryChannels);
  }

  // ─── Boot ───────────────────────────────────────────────────────────────────

  /**
   * Start all enabled channels from config.
   *
   * Primary channel failures throw (boot cannot continue).
   * Non-primary failures are recorded and the agent is notified.
   *
   * Returns the list of successfully started plugins.
   */
  async startAll(channelConfigs: ChannelConfig[]): Promise<ChannelPlugin[]> {
    for (const config of channelConfigs) {
      if (config.enabled === false) continue;
      this.configs.set(config.type, config);

      const plugin = this.createPlugin(config);
      if (plugin === null) continue;

      try {
        await plugin.start(this.bus);
        this.registerLive(plugin);
        console.log(`[channels] '${plugin.id}' started`);
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : String(err);

        if (this.primaryChannels.has(plugin.id)) {
          throw new Error(`[channels] primary channel '${plugin.id}' failed to start: ${errMsg}`);
        }

        console.warn(`[channels] '${plugin.id}' failed to start (non-fatal): ${errMsg}`);
        this.failed.set(plugin.id, {
          channelId: plugin.id,
          error: errMsg,
          timestamp: Date.now(),
          config,
        });
      }
    }

    return Array.from(this.live.values());
  }

  // ─── Restart ────────────────────────────────────────────────────────────────

  /**
   * Restart a channel by ID.
   *
   * Flow: stop existing (if running) → recreate from config → start.
   * On success, the channel moves from failed→live (or stays in live).
   * On failure, it moves to/stays in failed with the new error.
   *
   * Returns a status message.
   */
  async restart(channelId: string): Promise<string> {
    // Find the config — check by type since that's how we key configs
    // Channel id and type are usually the same (telegram, browser, mesh-hub, etc.)
    const config = this.findConfig(channelId);
    if (!config) {
      return `No config found for channel '${channelId}'. Available: ${Array.from(this.configs.keys()).join(', ')}`;
    }

    // Stop existing if running
    const existing = this.live.get(channelId);
    if (existing) {
      try {
        await existing.stop();
        console.log(`[channels] '${channelId}' stopped for restart`);
      } catch (err) {
        console.warn(`[channels] error stopping '${channelId}':`, err);
      }
      this.unregisterLive(channelId);
    }

    // Clear any previous failure
    this.failed.delete(channelId);

    // Recreate from config
    const plugin = this.createPlugin(config);
    if (plugin === null) {
      const msg = `Failed to create plugin for '${channelId}' from config`;
      this.failed.set(channelId, {
        channelId,
        error: msg,
        timestamp: Date.now(),
        config,
      });
      return msg;
    }

    // Start
    try {
      await plugin.start(this.bus);
      this.registerLive(plugin);
      console.log(`[channels] '${channelId}' restarted successfully`);
      return `Channel '${channelId}' restarted successfully`;
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      this.failed.set(channelId, {
        channelId,
        error: errMsg,
        timestamp: Date.now(),
        config,
      });
      console.warn(`[channels] '${channelId}' restart failed: ${errMsg}`);
      return `Channel '${channelId}' restart failed: ${errMsg}`;
    }
  }

  // ─── Status ─────────────────────────────────────────────────────────────────

  /**
   * Get status of all known channels.
   */
  status(): ChannelStatus[] {
    const result: ChannelStatus[] = [];

    for (const [id, _plugin] of this.live) {
      result.push({ id, state: 'running' });
    }

    for (const [id, failure] of this.failed) {
      if (!this.live.has(id)) { // Don't double-report if somehow in both
        result.push({
          id,
          state: 'failed',
          error: failure.error,
          failedAt: failure.timestamp,
        });
      }
    }

    return result;
  }

  /**
   * Get failure details for channels that failed to start.
   * Used by the context builder to inject notices into the system prompt.
   * Returns empty array if all channels are healthy.
   */
  getFailures(): ChannelFailure[] {
    return Array.from(this.failed.values());
  }

  /**
   * Get all live channel plugins (for shutdown, mesh wiring, etc.)
   */
  getLiveChannels(): ChannelPlugin[] {
    return Array.from(this.live.values());
  }

  /**
   * Get a live channel by ID.
   */
  getChannel(id: string): ChannelPlugin | undefined {
    return this.live.get(id);
  }

  // ─── Shutdown ───────────────────────────────────────────────────────────────

  /**
   * Stop all live channels gracefully.
   */
  async stopAll(): Promise<void> {
    for (const [id, plugin] of this.live) {
      try {
        await plugin.stop();
        console.log(`[channels] '${id}' stopped`);
      } catch (err) {
        console.error(`[channels] error stopping '${id}':`, err);
      }
    }
    this.live.clear();
    this.channelActionsMap.clear();
  }

  // ─── Internal ───────────────────────────────────────────────────────────────

  private registerLive(plugin: ChannelPlugin): void {
    this.live.set(plugin.id, plugin);
    // Update the actions map so the message tool can reach this channel
    if ('actions' in plugin && plugin.actions != null) {
      this.channelActionsMap.set(plugin.id, plugin.actions);
    }
  }

  private unregisterLive(channelId: string): void {
    this.live.delete(channelId);
    this.channelActionsMap.delete(channelId);
  }

  private findConfig(channelId: string): ChannelConfig | undefined {
    // Direct match by type
    const direct = this.configs.get(channelId);
    if (direct) return direct;

    // Also check failure records (they store the config)
    const failure = this.failed.get(channelId);
    if (failure) return failure.config;

    return undefined;
  }
}
