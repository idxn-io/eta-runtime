/**
 * src/operations/metrics.ts
 *
 * Operation metrics collector — tracks latency, throughput, and error rates
 * for the Operation Executor.
 *
 * Maintains:
 *   - Latency histogram (bucketed by source)
 *   - Completed/error/cancelled counts
 *   - Recent operations ring buffer (last N completed)
 *   - Per-source breakdown
 *
 * Thread-safe by virtue of Node.js single-threaded execution.
 */

import type { Operation, OperationResult, OperationSource, OperationStatus } from './types.js';

// ─── Types ────────────────────────────────────────────────────────────────────

/** Summary of a completed operation — lightweight, no full descriptor */
export interface OperationSummary {
  id: string;
  source: OperationSource;
  label: string;
  sessionKey: string;
  model?: string;
  priority: number;
  status: OperationStatus;
  durationMs: number;
  completedAt: number;
  error?: string;
}

/** Latency percentiles */
export interface LatencyStats {
  count: number;
  p50: number;
  p90: number;
  p99: number;
  min: number;
  max: number;
  mean: number;
}

/** Per-source breakdown */
export interface SourceStats {
  completed: number;
  errored: number;
  cancelled: number;
  latency: LatencyStats;
}

/** Full metrics snapshot */
export interface OperationMetrics {
  /** Total operations completed (all statuses) */
  totalCompleted: number;
  /** Breakdown by status */
  byStatus: Record<OperationStatus, number>;
  /** Breakdown by source */
  bySource: Record<string, SourceStats>;
  /** Overall latency stats */
  latency: LatencyStats;
  /** Recent operations (most recent first) */
  recent: OperationSummary[];
  /** Uptime since metrics collector was created */
  uptimeMs: number;
}

// ─── Percentile Helper ────────────────────────────────────────────────────────

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.ceil((p / 100) * sorted.length) - 1;
  return sorted[Math.max(0, idx)]!;
}

function computeLatencyStats(latencies: number[]): LatencyStats {
  if (latencies.length === 0) {
    return { count: 0, p50: 0, p90: 0, p99: 0, min: 0, max: 0, mean: 0 };
  }
  const sorted = [...latencies].sort((a, b) => a - b);
  const sum = sorted.reduce((a, b) => a + b, 0);
  return {
    count: sorted.length,
    p50: percentile(sorted, 50),
    p90: percentile(sorted, 90),
    p99: percentile(sorted, 99),
    min: sorted[0]!,
    max: sorted[sorted.length - 1]!,
    mean: Math.round(sum / sorted.length),
  };
}

// ─── MetricsCollector ─────────────────────────────────────────────────────────

/** Default ring buffer size for recent operations */
const DEFAULT_RECENT_SIZE = 100;

/** Max latency samples to keep per source (rolling window) */
const MAX_LATENCY_SAMPLES = 1000;

export class MetricsCollector {
  private readonly recentOps: OperationSummary[] = [];
  private readonly recentSize: number;
  private readonly createdAt = Date.now();

  /** Counters by status */
  private readonly statusCounts: Record<string, number> = {};

  /** Per-source latency samples and counters */
  private readonly sourceLatencies = new Map<string, number[]>();
  private readonly sourceStatusCounts = new Map<string, Record<string, number>>();

  /** Global latency samples */
  private readonly globalLatencies: number[] = [];

  constructor(recentSize: number = DEFAULT_RECENT_SIZE) {
    this.recentSize = recentSize;
  }

  /**
   * Record a completed operation.
   * Called by the executor after every operation (success, error, cancel, timeout).
   */
  record(operation: Operation, result: OperationResult): void {
    const summary: OperationSummary = {
      id: operation.id,
      source: operation.source,
      label: operation.label,
      sessionKey: result.sessionKey,
      model: operation.model,
      priority: operation.priority,
      status: result.status,
      durationMs: result.durationMs ?? 0,
      completedAt: Date.now(),
      error: result.error,
    };

    // Ring buffer — newest first
    this.recentOps.unshift(summary);
    if (this.recentOps.length > this.recentSize) {
      this.recentOps.pop();
    }

    // Status counts
    this.statusCounts[result.status] = (this.statusCounts[result.status] ?? 0) + 1;

    // Global latency
    this.globalLatencies.push(summary.durationMs);
    if (this.globalLatencies.length > MAX_LATENCY_SAMPLES) {
      this.globalLatencies.shift();
    }

    // Per-source
    const source = operation.source;
    if (!this.sourceLatencies.has(source)) {
      this.sourceLatencies.set(source, []);
      this.sourceStatusCounts.set(source, {});
    }
    const srcLatencies = this.sourceLatencies.get(source)!;
    srcLatencies.push(summary.durationMs);
    if (srcLatencies.length > MAX_LATENCY_SAMPLES) {
      srcLatencies.shift();
    }

    const srcCounts = this.sourceStatusCounts.get(source)!;
    srcCounts[result.status] = (srcCounts[result.status] ?? 0) + 1;
  }

  /**
   * Get a full metrics snapshot.
   */
  getMetrics(): OperationMetrics {
    const bySource: Record<string, SourceStats> = {};

    for (const [source, latencies] of this.sourceLatencies) {
      const counts = this.sourceStatusCounts.get(source) ?? {};
      bySource[source] = {
        completed: counts['complete'] ?? 0,
        errored: counts['error'] ?? 0,
        cancelled: (counts['cancelled'] ?? 0) + (counts['timeout'] ?? 0),
        latency: computeLatencyStats(latencies),
      };
    }

    const total =
      (this.statusCounts['complete'] ?? 0) +
      (this.statusCounts['error'] ?? 0) +
      (this.statusCounts['cancelled'] ?? 0) +
      (this.statusCounts['timeout'] ?? 0);

    return {
      totalCompleted: total,
      byStatus: {
        complete: this.statusCounts['complete'] ?? 0,
        error: this.statusCounts['error'] ?? 0,
        cancelled: this.statusCounts['cancelled'] ?? 0,
        timeout: this.statusCounts['timeout'] ?? 0,
      },
      bySource,
      latency: computeLatencyStats(this.globalLatencies),
      recent: [...this.recentOps],
      uptimeMs: Date.now() - this.createdAt,
    };
  }

  /**
   * Get just the recent operations (for lightweight polling).
   */
  getRecent(limit?: number): OperationSummary[] {
    const n = limit ?? this.recentSize;
    return this.recentOps.slice(0, n);
  }

  /**
   * Reset all metrics (useful for testing).
   */
  reset(): void {
    this.recentOps.length = 0;
    this.globalLatencies.length = 0;
    this.sourceLatencies.clear();
    this.sourceStatusCounts.clear();
    for (const key of Object.keys(this.statusCounts)) {
      delete this.statusCounts[key];
    }
  }
}
