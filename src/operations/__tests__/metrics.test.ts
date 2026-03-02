/**
 * src/operations/__tests__/metrics.test.ts
 *
 * Tests for MetricsCollector — latency tracking, ring buffer, per-source breakdown.
 */

import { describe, it, expect, beforeEach } from 'vitest';
import { MetricsCollector } from '../metrics.js';
import type { Operation, OperationResult } from '../types.js';
import { OperationPriority } from '../types.js';

// ─── Helpers ──────────────────────────────────────────────────────────────────

function makeOp(overrides: Partial<Operation> = {}): Operation {
  return {
    id: `op-${Math.random().toString(36).slice(2, 8)}`,
    source: 'channel',
    label: 'test-op',
    session: { mode: 'existing', key: 'test-session' },
    message: 'hello',
    priority: OperationPriority.INTERACTIVE,
    delivery: { mode: 'return' },
    streaming: false,
    ...overrides,
  } as Operation;
}

function makeResult(overrides: Partial<OperationResult> = {}): OperationResult {
  return {
    operationId: 'op-test',
    sessionKey: 'test-session',
    response: 'done',
    status: 'complete',
    durationMs: 100,
    ...overrides,
  };
}

// ─── Tests ────────────────────────────────────────────────────────────────────

describe('MetricsCollector', () => {
  let collector: MetricsCollector;

  beforeEach(() => {
    collector = new MetricsCollector(10); // small ring buffer for tests
  });

  it('starts with zero metrics', () => {
    const m = collector.getMetrics();
    expect(m.totalCompleted).toBe(0);
    expect(m.byStatus.complete).toBe(0);
    expect(m.recent).toHaveLength(0);
    expect(m.latency.count).toBe(0);
  });

  it('records a successful operation', () => {
    const op = makeOp();
    const result = makeResult({ operationId: op.id, durationMs: 250 });

    collector.record(op, result);

    const m = collector.getMetrics();
    expect(m.totalCompleted).toBe(1);
    expect(m.byStatus.complete).toBe(1);
    expect(m.recent).toHaveLength(1);
    expect(m.recent[0]!.durationMs).toBe(250);
    expect(m.latency.count).toBe(1);
    expect(m.latency.mean).toBe(250);
  });

  it('records error operations', () => {
    const op = makeOp();
    const result = makeResult({
      operationId: op.id,
      status: 'error',
      error: 'kaboom',
      durationMs: 50,
    });

    collector.record(op, result);

    const m = collector.getMetrics();
    expect(m.byStatus.error).toBe(1);
    expect(m.recent[0]!.error).toBe('kaboom');
  });

  it('tracks per-source breakdown', () => {
    collector.record(
      makeOp({ source: 'channel' }),
      makeResult({ durationMs: 100 }),
    );
    collector.record(
      makeOp({ source: 'scheduler' }),
      makeResult({ durationMs: 200 }),
    );
    collector.record(
      makeOp({ source: 'channel' }),
      makeResult({ durationMs: 300 }),
    );

    const m = collector.getMetrics();
    expect(m.bySource['channel']!.completed).toBe(2);
    expect(m.bySource['scheduler']!.completed).toBe(1);
    expect(m.bySource['channel']!.latency.count).toBe(2);
    expect(m.bySource['channel']!.latency.mean).toBe(200); // (100+300)/2
  });

  it('computes latency percentiles correctly', () => {
    // Record 10 operations with latencies 100, 200, ..., 1000
    for (let i = 1; i <= 10; i++) {
      collector.record(
        makeOp(),
        makeResult({ durationMs: i * 100 }),
      );
    }

    const m = collector.getMetrics();
    expect(m.latency.count).toBe(10);
    expect(m.latency.min).toBe(100);
    expect(m.latency.max).toBe(1000);
    expect(m.latency.mean).toBe(550); // (100+...+1000)/10
    expect(m.latency.p50).toBe(500);
    expect(m.latency.p90).toBe(900);
    expect(m.latency.p99).toBe(1000);
  });

  it('maintains ring buffer with max size', () => {
    // Ring buffer size is 10 in our test collector
    for (let i = 0; i < 15; i++) {
      collector.record(
        makeOp({ label: `op-${i}` }),
        makeResult({ durationMs: i }),
      );
    }

    const m = collector.getMetrics();
    expect(m.recent).toHaveLength(10);
    // Most recent first
    expect(m.recent[0]!.label).toBe('op-14');
    expect(m.recent[9]!.label).toBe('op-5');
  });

  it('getRecent() returns limited subset', () => {
    for (let i = 0; i < 5; i++) {
      collector.record(makeOp(), makeResult());
    }

    expect(collector.getRecent(3)).toHaveLength(3);
    expect(collector.getRecent()).toHaveLength(5);
  });

  it('reset() clears all metrics', () => {
    collector.record(makeOp(), makeResult());
    collector.record(makeOp(), makeResult({ status: 'error' }));

    collector.reset();

    const m = collector.getMetrics();
    expect(m.totalCompleted).toBe(0);
    expect(m.recent).toHaveLength(0);
    expect(m.latency.count).toBe(0);
  });

  it('groups cancelled and timeout into cancelled count in source stats', () => {
    collector.record(
      makeOp({ source: 'subagent' }),
      makeResult({ status: 'cancelled' }),
    );
    collector.record(
      makeOp({ source: 'subagent' }),
      makeResult({ status: 'timeout' }),
    );

    const m = collector.getMetrics();
    expect(m.bySource['subagent']!.cancelled).toBe(2);
    expect(m.bySource['subagent']!.completed).toBe(0);
  });

  it('tracks uptime', () => {
    const m = collector.getMetrics();
    expect(m.uptimeMs).toBeGreaterThanOrEqual(0);
    expect(m.uptimeMs).toBeLessThan(5000); // should be nearly instant
  });
});
