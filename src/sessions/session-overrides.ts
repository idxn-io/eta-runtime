/**
 * src/sessions/session-overrides.ts
 *
 * Session-scoped configuration overrides with lease-based decay.
 *
 * Allows temporary per-session changes to inference configuration (model,
 * thinking budget, maxTokens, etc.) that automatically decay back to base
 * config after a specified lease expires.
 *
 * Lease types:
 * - turns: Expires after N inference completions
 * - time: Expires after N milliseconds
 * - until-idle: Expires after N ms of inactivity (no messages)
 * - sticky: Never expires (explicit reset required)
 *
 * Design:
 * - Overrides are stored in-memory only (don't survive restart)
 * - Each override has a lease that tracks decay condition
 * - decrementLease() is called after each inference turn
 * - touchActivity() is called on each message (for until-idle)
 * - getEffectiveConfig() merges base config with active overrides
 */

import type { EventBus } from '../core/event-bus.js';
import { BaseEvent } from '../core/events.js';
import type { ModePreset } from '../runtime/types.js';

const SOURCE = 'session-overrides';

// ─── Types ────────────────────────────────────────────────────────────────────

/** Lease specification for how long an override persists */
export interface LeaseSpec {
  type: 'turns' | 'time' | 'until-idle' | 'sticky';
  /** For type: 'turns' — remaining turn count */
  remaining?: number;
  /** For type: 'time' — absolute expiry timestamp (ms since epoch) */
  expiresAt?: number;
  /** For type: 'until-idle' — idle timeout in ms */
  idleMs?: number;
  /** For type: 'until-idle' — last activity timestamp */
  lastActivity?: number;
}

/** Thinking/CoT configuration */
export interface ThinkingConfig {
  /** Whether thinking is enabled */
  enabled: boolean;
  /** Max thinking tokens per turn (e.g., 16000, 32000). Used for extended mode. */
  budgetTokens: number;
  /** Thinking API mode — 'adaptive' for effort-based, 'extended' for budget-based */
  mode?: 'extended' | 'adaptive';
  /** Effort level for adaptive thinking (ignored in extended mode) */
  effort?: 'low' | 'medium' | 'high' | 'xhigh' | 'max';
}

/** Configuration values that can be overridden per-session */
export interface SessionConfigOverride {
  /** Model alias or full model ID */
  model?: string;
  /** Extended thinking configuration */
  thinking?: ThinkingConfig;
  /** Max output tokens */
  maxTokens?: number;
  /** Temperature override */
  temperature?: number;
}

/** Full override entry with lease */
export interface SessionOverrideEntry {
  /** The configuration overrides */
  config: SessionConfigOverride;
  /** Lease controlling when this expires */
  lease: LeaseSpec;
  /** Human-readable reason for the override (for logging/audit) */
  reason?: string;
  /** Timestamp when override was created */
  createdAt: number;
}

// Re-export ModePreset from runtime/types for convenience
export type { ModePreset } from '../runtime/types.js';

// ─── Events ───────────────────────────────────────────────────────────────────

/** Emitted when a session override is applied */
export class SessionOverrideAppliedEvent extends BaseEvent {
  static readonly eventName = 'SessionOverrideApplied';

  constructor(
    readonly sessionKey: string,
    readonly override: SessionConfigOverride,
    readonly lease: LeaseSpec,
    readonly reason: string | undefined,
    source: string,
  ) {
    super(source, sessionKey);
  }
}

/** Emitted when a session override expires/decays */
export class SessionOverrideExpiredEvent extends BaseEvent {
  static readonly eventName = 'SessionOverrideExpired';

  constructor(
    readonly sessionKey: string,
    readonly reason: 'turns' | 'time' | 'idle' | 'manual',
    source: string,
  ) {
    super(source, sessionKey);
  }
}

// ─── SessionOverrideManager ───────────────────────────────────────────────────

export class SessionOverrideManager {
  /** Active overrides by session key */
  private readonly overrides = new Map<string, SessionOverrideEntry>();

  /** Idle check interval handle */
  private idleCheckInterval: ReturnType<typeof setInterval> | null = null;

  constructor(
    private readonly bus: EventBus,
    private readonly defaultLease: Partial<LeaseSpec> = { type: 'turns', remaining: 10 },
  ) {
    // Start idle checker for until-idle leases
    this.startIdleChecker();
  }

  // ─── Apply Override ─────────────────────────────────────────────────────────

  /**
   * Apply a configuration override to a session.
   * Replaces any existing override for the session.
   */
  applyOverride(
    sessionKey: string,
    config: SessionConfigOverride,
    lease?: Partial<LeaseSpec>,
    reason?: string,
  ): void {
    const now = Date.now();

    // Build full lease spec from partial + defaults
    const fullLease: LeaseSpec = {
      type: lease?.type ?? this.defaultLease.type ?? 'turns',
      remaining: lease?.remaining ?? this.defaultLease.remaining ?? 10,
      expiresAt: undefined,
      idleMs: lease?.idleMs ?? 300_000, // 5 min default idle timeout
      lastActivity: now,
    };

    // Compute absolute expiry for time-based leases
    if (fullLease.type === 'time') {
      const durationMs = lease?.expiresAt ?? lease?.remaining ?? 1800_000; // 30 min default
      fullLease.expiresAt = now + (typeof durationMs === 'number' ? durationMs : 1800_000);
    }

    const entry: SessionOverrideEntry = {
      config,
      lease: fullLease,
      reason,
      createdAt: now,
    };

    this.overrides.set(sessionKey, entry);

    this.bus.emitSync(
      new SessionOverrideAppliedEvent(sessionKey, config, fullLease, reason, SOURCE),
    );

    console.log(
      `[${SOURCE}] override applied to ${sessionKey}: ` +
      `model=${config.model ?? 'unchanged'}, ` +
      `thinking=${config.thinking?.budgetTokens ?? 'unchanged'}, ` +
      `lease=${fullLease.type}` +
      (fullLease.type === 'turns' ? `:${fullLease.remaining}` : ''),
    );
  }

  // ─── Apply Mode Preset ──────────────────────────────────────────────────────

  /**
   * Apply a named mode preset to a session.
   * Convenience wrapper around applyOverride().
   */
  applyMode(
    sessionKey: string,
    preset: ModePreset,
    lease?: Partial<LeaseSpec>,
    reason?: string,
  ): void {
    const config: SessionConfigOverride = {
      model: preset.model,
      thinking: preset.effort
        // Adaptive thinking: effort-based, always enabled
        ? { enabled: true, budgetTokens: 0, effort: preset.effort }
        // Extended thinking: budget-based
        : preset.thinking > 0
          ? { enabled: true, budgetTokens: preset.thinking }
          : { enabled: false, budgetTokens: 0 },
      maxTokens: preset.maxTokens,
    };

    this.applyOverride(sessionKey, config, lease, reason);
  }

  // ─── Clear Override ─────────────────────────────────────────────────────────

  /**
   * Manually clear an override, returning to base config.
   */
  clearOverride(sessionKey: string, reason: 'manual' | 'turns' | 'time' | 'idle' = 'manual'): boolean {
    const existed = this.overrides.delete(sessionKey);

    if (existed) {
      this.bus.emitSync(new SessionOverrideExpiredEvent(sessionKey, reason, SOURCE));
      console.log(`[${SOURCE}] override cleared for ${sessionKey}: reason=${reason}`);
    }

    return existed;
  }

  // ─── Get Effective Config ───────────────────────────────────────────────────

  /**
   * Get the active override for a session, or undefined if none.
   */
  getOverride(sessionKey: string): SessionOverrideEntry | undefined {
    return this.overrides.get(sessionKey);
  }

  /**
   * Check if a session has an active override.
   */
  hasOverride(sessionKey: string): boolean {
    return this.overrides.has(sessionKey);
  }

  /**
   * Get effective model for a session (override or base).
   */
  getEffectiveModel(sessionKey: string, baseModel: string): string {
    const override = this.overrides.get(sessionKey);
    return override?.config.model ?? baseModel;
  }

  /**
   * Get effective thinking config for a session.
   */
  getEffectiveThinking(sessionKey: string): ThinkingConfig | undefined {
    const override = this.overrides.get(sessionKey);
    return override?.config.thinking;
  }

  /**
   * Get effective maxTokens for a session (override or undefined for base).
   */
  getEffectiveMaxTokens(sessionKey: string): number | undefined {
    const override = this.overrides.get(sessionKey);
    return override?.config.maxTokens;
  }

  // ─── Lease Management ───────────────────────────────────────────────────────

  /**
   * Decrement turn-based leases after an inference completion.
   * Called by the inference loop after each successful turn.
   */
  decrementLease(sessionKey: string): void {
    const entry = this.overrides.get(sessionKey);
    if (!entry) return;

    const { lease } = entry;

    switch (lease.type) {
      case 'turns':
        if (lease.remaining !== undefined) {
          lease.remaining--;
          console.log(`[${SOURCE}] lease decremented for ${sessionKey}: ${lease.remaining} turns remaining`);
          if (lease.remaining <= 0) {
            this.clearOverride(sessionKey, 'turns');
          }
        }
        break;

      case 'time':
        // Time-based expiry is checked passively
        if (lease.expiresAt !== undefined && Date.now() >= lease.expiresAt) {
          this.clearOverride(sessionKey, 'time');
        }
        break;

      case 'until-idle':
        // Idle-based expiry is checked by the background interval
        // Just update last activity here
        lease.lastActivity = Date.now();
        break;

      case 'sticky':
        // Never decays
        break;
    }
  }

  /**
   * Update last activity timestamp for until-idle leases.
   * Called on each incoming message.
   */
  touchActivity(sessionKey: string): void {
    const entry = this.overrides.get(sessionKey);
    if (!entry || entry.lease.type !== 'until-idle') return;

    entry.lease.lastActivity = Date.now();
  }

  /**
   * Get remaining lease info for display.
   */
  getLeaseInfo(sessionKey: string): { type: string; remaining: string } | undefined {
    const entry = this.overrides.get(sessionKey);
    if (!entry) return undefined;

    const { lease } = entry;

    switch (lease.type) {
      case 'turns':
        return { type: 'turns', remaining: `${lease.remaining ?? 0} turns` };
      case 'time': {
        const remainingMs = (lease.expiresAt ?? 0) - Date.now();
        const remainingMin = Math.ceil(remainingMs / 60_000);
        return { type: 'time', remaining: `${remainingMin} minutes` };
      }
      case 'until-idle': {
        const idleMs = Date.now() - (lease.lastActivity ?? 0);
        const idleRemaining = (lease.idleMs ?? 300_000) - idleMs;
        const idleSec = Math.ceil(idleRemaining / 1000);
        return { type: 'until-idle', remaining: `${idleSec}s until idle expiry` };
      }
      case 'sticky':
        return { type: 'sticky', remaining: 'never (manual reset required)' };
    }
  }

  // ─── Background Idle Checker ────────────────────────────────────────────────

  private startIdleChecker(): void {
    // Check every 30 seconds for idle lease expiry
    this.idleCheckInterval = setInterval(() => {
      const now = Date.now();

      for (const [sessionKey, entry] of this.overrides) {
        const { lease } = entry;

        if (lease.type === 'until-idle') {
          const idleMs = now - (lease.lastActivity ?? 0);
          if (idleMs >= (lease.idleMs ?? 300_000)) {
            this.clearOverride(sessionKey, 'idle');
          }
        } else if (lease.type === 'time') {
          if (lease.expiresAt !== undefined && now >= lease.expiresAt) {
            this.clearOverride(sessionKey, 'time');
          }
        }
      }
    }, 30_000);
  }

  /**
   * Stop the background idle checker.
   * Called during shutdown.
   */
  dispose(): void {
    if (this.idleCheckInterval) {
      clearInterval(this.idleCheckInterval);
      this.idleCheckInterval = null;
    }
  }

  // ─── Debugging ──────────────────────────────────────────────────────────────

  /**
   * List all active overrides (for debugging/status).
   */
  listOverrides(): Array<{ sessionKey: string; entry: SessionOverrideEntry }> {
    return Array.from(this.overrides.entries()).map(([sessionKey, entry]) => ({
      sessionKey,
      entry,
    }));
  }
}
