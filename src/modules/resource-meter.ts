/**
 * src/modules/resource-meter.ts
 *
 * Per-module resource metering with fatigue-based throttling.
 *
 * Design principle: muscles don't hard-stop at a limit — they fatigue.
 * The system degrades gracefully: warnings → delays → alerts → hard throttle.
 * Modules can always check their fatigue level and back off voluntarily.
 *
 * Each ResourceMeter tracks consumption across rolling 1-hour windows.
 * The loader creates one per module and injects it via ModuleContext.
 *
 * Resource categories:
 * - exec: subprocess spawns (shell commands)
 * - http: outbound HTTP requests (fetch/curl)
 * - message: outbound messages to channels
 * - inference: triggered inference calls
 *
 * Fatigue thresholds (per hour):
 * - 0.0–0.5: Green — no degradation
 * - 0.5–0.8: Yellow — warning emitted, artificial delay added
 * - 0.8–1.0: Red — alert emitted, heavy throttle
 * - 1.0+: Critical — hard throttle, notification to operator
 */

import { execSync, type ExecSyncOptions } from 'node:child_process';
import type { EventBus } from '../core/event-bus.js';

// ─── Types ──────────────────────────────────────────────────────────────────

export type ResourceCategory = 'exec' | 'http' | 'message' | 'inference';

export interface ResourceLimits {
  /** Max exec calls per hour before fatigue starts */
  exec: number;
  /** Max HTTP calls per hour */
  http: number;
  /** Max outbound messages per hour */
  message: number;
  /** Max inference triggers per hour */
  inference: number;
}

export interface ResourceSnapshot {
  /** Current counts in the rolling window */
  counts: Record<ResourceCategory, number>;
  /** Per-category fatigue 0.0–1.0+ */
  fatigue: Record<ResourceCategory, number>;
  /** Overall fatigue (max of all categories) */
  overall: number;
  /** Rolling window start */
  windowStart: number;
}

interface UsageEntry {
  timestamp: number;
  category: ResourceCategory;
}

// ─── Default Limits ─────────────────────────────────────────────────────────

export const DEFAULT_LIMITS: ResourceLimits = {
  exec: 30,    // 30 subprocess calls/hour
  http: 60,    // 60 HTTP requests/hour
  message: 12, // 12 outbound messages/hour
  inference: 4, // 4 inference triggers/hour
};

// ─── Fatigue Zones ──────────────────────────────────────────────────────────

const ZONE_GREEN = 0.5;    // No degradation below this
const ZONE_YELLOW = 0.8;   // Warning + mild delay
const ZONE_RED = 1.0;      // Alert + heavy throttle

// Delay curves (milliseconds added per call)
const DELAY_YELLOW_MS = 500;   // 0.5s per call in yellow zone
const DELAY_RED_MS = 3000;     // 3s per call in red zone
const DELAY_CRITICAL_MS = 10000; // 10s per call past limit

const WINDOW_MS = 60 * 60 * 1000; // 1-hour rolling window

// ─── ResourceMeter ──────────────────────────────────────────────────────────

export class ResourceMeter {
  private readonly moduleId: string;
  private readonly limits: ResourceLimits;
  private readonly bus: EventBus | null;
  private readonly entries: UsageEntry[] = [];
  private warningEmitted: Record<ResourceCategory, boolean> = {
    exec: false, http: false, message: false, inference: false,
  };
  private alertEmitted: Record<ResourceCategory, boolean> = {
    exec: false, http: false, message: false, inference: false,
  };

  constructor(moduleId: string, limits?: Partial<ResourceLimits>, bus?: EventBus) {
    this.moduleId = moduleId;
    this.limits = { ...DEFAULT_LIMITS, ...limits };
    this.bus = bus ?? null;
  }

  // ─── Core Metering ──────────────────────────────────────────────────────

  /** Record a resource usage event and return the current fatigue for that category */
  private record(category: ResourceCategory): number {
    this.prune();
    this.entries.push({ timestamp: Date.now(), category });

    const fatigue = this.categoryFatigue(category);

    // Emit warnings/alerts on threshold crossings
    if (fatigue >= ZONE_YELLOW && !this.warningEmitted[category]) {
      this.warningEmitted[category] = true;
      this.log('warn', `${category} fatigue at ${(fatigue * 100).toFixed(0)}% — slowing down`);
    }
    if (fatigue >= ZONE_RED && !this.alertEmitted[category]) {
      this.alertEmitted[category] = true;
      this.log('error', `${category} fatigue CRITICAL at ${(fatigue * 100).toFixed(0)}% — heavy throttle active`);
    }

    return fatigue;
  }

  /** Calculate fatigue-based delay in ms. Returns 0 if in green zone. */
  private fatigueDelay(category: ResourceCategory): number {
    const fatigue = this.categoryFatigue(category);

    if (fatigue < ZONE_GREEN) return 0;
    if (fatigue < ZONE_YELLOW) {
      // Linear ramp from 0 to DELAY_YELLOW_MS
      const t = (fatigue - ZONE_GREEN) / (ZONE_YELLOW - ZONE_GREEN);
      return Math.round(t * DELAY_YELLOW_MS);
    }
    if (fatigue < ZONE_RED) {
      // Linear ramp from DELAY_YELLOW_MS to DELAY_RED_MS
      const t = (fatigue - ZONE_YELLOW) / (ZONE_RED - ZONE_YELLOW);
      return Math.round(DELAY_YELLOW_MS + t * (DELAY_RED_MS - DELAY_YELLOW_MS));
    }
    // Past limit — critical delay
    return DELAY_CRITICAL_MS;
  }

  /** Sleep for fatigue delay if needed */
  private async applyFatigue(category: ResourceCategory): Promise<void> {
    const delay = this.fatigueDelay(category);
    if (delay > 0) {
      await new Promise((resolve) => setTimeout(resolve, delay));
    }
  }

  /** Prune entries outside the rolling window */
  private prune(): void {
    const cutoff = Date.now() - WINDOW_MS;
    while (this.entries.length > 0 && this.entries[0]!.timestamp < cutoff) {
      this.entries.shift();
    }
    // Reset warning/alert flags if we've dropped back below thresholds
    for (const cat of ['exec', 'http', 'message', 'inference'] as ResourceCategory[]) {
      const f = this.categoryFatigue(cat);
      if (f < ZONE_YELLOW) this.warningEmitted[cat] = false;
      if (f < ZONE_RED) this.alertEmitted[cat] = false;
    }
  }

  /** Count entries in the current window for a category */
  private categoryCount(category: ResourceCategory): number {
    const cutoff = Date.now() - WINDOW_MS;
    return this.entries.filter((e) => e.category === category && e.timestamp >= cutoff).length;
  }

  /** Fatigue ratio for a category: count / limit */
  private categoryFatigue(category: ResourceCategory): number {
    const limit = this.limits[category];
    if (limit <= 0) return 0;
    return this.categoryCount(category) / limit;
  }

  private log(level: 'info' | 'warn' | 'error', msg: string): void {
    const prefix = `[resource-meter:${this.moduleId}]`;
    if (level === 'error') console.error(`${prefix} ${msg}`);
    else if (level === 'warn') console.warn(`${prefix} ${msg}`);
    else console.log(`${prefix} ${msg}`);
  }

  // ─── Public API: Metered Operations ───────────────────────────────────

  /**
   * Execute a shell command with resource metering.
   * Applies fatigue delay before execution if in yellow/red zone.
   */
  async exec(command: string, opts?: ExecSyncOptions & { timeout?: number }): Promise<string> {
    await this.applyFatigue('exec');
    this.record('exec');

    try {
      const result = execSync(command, {
        ...opts,
        encoding: 'utf-8' as const,
        timeout: opts?.timeout ?? 15000,
      });
      return (result as string).trim();
    } catch (err: any) {
      // Return stderr or error message rather than throwing
      const stderr = typeof err?.stderr === 'string' ? err.stderr.trim() : '';
      return stderr || err?.message || 'exec failed';
    }
  }

  /**
   * Make an HTTP request via curl with resource metering.
   * Applies fatigue delay before execution if in yellow/red zone.
   */
  async fetch(url: string, opts?: {
    headers?: Record<string, string>;
    method?: string;
    body?: string;
    timeout?: number;
  }): Promise<{ status: number; body: string }> {
    await this.applyFatigue('http');
    this.record('http');

    const args = ['curl', '-s', '-w', '\\n%{http_code}'];
    if (opts?.method) args.push('-X', opts.method);
    if (opts?.headers) {
      for (const [k, v] of Object.entries(opts.headers)) {
        args.push('-H', `${k}: ${v}`);
      }
    }
    if (opts?.body) {
      args.push('-d', opts.body);
      if (!opts.headers?.['Content-Type']) {
        args.push('-H', 'Content-Type: application/json');
      }
    }
    args.push(url);

    try {
      const raw = execSync(args.join(' '), {
        encoding: 'utf-8',
        timeout: opts?.timeout ?? 15000,
      }).trim();

      const lines = raw.split('\n');
      const statusCode = parseInt(lines.pop() ?? '0', 10);
      const body = lines.join('\n');

      return { status: statusCode, body };
    } catch (err: any) {
      return { status: 0, body: err?.message ?? 'fetch failed' };
    }
  }

  /**
   * Record a message send. Call this when using tools.execute() to send messages.
   * Returns the fatigue-adjusted delay that was applied.
   */
  async recordMessage(): Promise<number> {
    const delay = this.fatigueDelay('message');
    await this.applyFatigue('message');
    this.record('message');
    return delay;
  }

  /**
   * Record an inference trigger.
   * Returns the fatigue-adjusted delay that was applied.
   */
  async recordInference(): Promise<number> {
    const delay = this.fatigueDelay('inference');
    await this.applyFatigue('inference');
    this.record('inference');
    return delay;
  }

  // ─── Public API: Introspection ────────────────────────────────────────

  /** Get current resource usage snapshot */
  usage(): ResourceSnapshot {
    this.prune();
    const categories: ResourceCategory[] = ['exec', 'http', 'message', 'inference'];
    const counts: Record<string, number> = {};
    const fatigue: Record<string, number> = {};

    for (const cat of categories) {
      counts[cat] = this.categoryCount(cat);
      fatigue[cat] = Math.round(this.categoryFatigue(cat) * 1000) / 1000;
    }

    return {
      counts: counts as Record<ResourceCategory, number>,
      fatigue: fatigue as Record<ResourceCategory, number>,
      overall: Math.max(...Object.values(fatigue)),
      windowStart: Date.now() - WINDOW_MS,
    };
  }

  /** Overall fatigue level 0.0–1.0+ (max across all categories) */
  fatigue(): number {
    return this.usage().overall;
  }

  /** Check if any category is in yellow zone or above */
  isFatigued(): boolean {
    return this.fatigue() >= ZONE_GREEN;
  }

  /** Check if any category is in red zone */
  isCritical(): boolean {
    return this.fatigue() >= ZONE_RED;
  }

  /** Get the limits this meter was configured with */
  getLimits(): Readonly<ResourceLimits> {
    return { ...this.limits };
  }
}
