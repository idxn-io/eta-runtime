import { describe, test, expect, beforeEach } from 'vitest';
import { OperationQueue } from '../queue.js';
import { OperationPriority } from '../types.js';
import type { Operation } from '../types.js';

// ── Helpers ───────────────────────────────────────────────────────────────────

function makeOp(overrides: Partial<Operation> = {}): Operation {
  return {
    id: overrides.id ?? `op-${Math.random().toString(36).slice(2, 8)}`,
    source: 'channel',
    label: overrides.label ?? 'test-op',
    session: { mode: 'existing', key: 'test-session' },
    message: 'test message',
    priority: overrides.priority ?? OperationPriority.INTERACTIVE,
    delivery: { mode: 'return' },
    ...overrides,
  };
}

describe('OperationQueue', () => {
  let queue: OperationQueue;

  beforeEach(() => {
    queue = new OperationQueue();
  });

  // ── Basic operations ──────────────────────────────────────────────────────

  test('starts empty', () => {
    expect(queue.isEmpty).toBe(true);
    expect(queue.depth).toBe(0);
  });

  test('enqueue increases depth', () => {
    queue.enqueue(makeOp());
    expect(queue.isEmpty).toBe(false);
    expect(queue.depth).toBe(1);
  });

  test('dequeue returns entry and decreases depth', () => {
    queue.enqueue(makeOp({ label: 'first' }));
    const entry = queue.dequeue();
    expect(entry).toBeDefined();
    expect(entry!.operation.label).toBe('first');
    expect(queue.isEmpty).toBe(true);
  });

  test('dequeue returns undefined on empty queue', () => {
    expect(queue.dequeue()).toBeUndefined();
  });

  // ── Priority ordering ─────────────────────────────────────────────────────

  test('dequeues by priority (lower number = higher priority)', () => {
    queue.enqueue(makeOp({ label: 'heartbeat', priority: OperationPriority.HEARTBEAT }));
    queue.enqueue(makeOp({ label: 'interactive', priority: OperationPriority.INTERACTIVE }));
    queue.enqueue(makeOp({ label: 'mesh', priority: OperationPriority.MESH_TASK }));

    expect(queue.dequeue()!.operation.label).toBe('interactive');
    expect(queue.dequeue()!.operation.label).toBe('mesh');
    expect(queue.dequeue()!.operation.label).toBe('heartbeat');
  });

  test('FIFO within same priority', () => {
    queue.enqueue(makeOp({ label: 'first', priority: OperationPriority.MESH_TASK }));
    queue.enqueue(makeOp({ label: 'second', priority: OperationPriority.MESH_TASK }));
    queue.enqueue(makeOp({ label: 'third', priority: OperationPriority.MESH_TASK }));

    expect(queue.dequeue()!.operation.label).toBe('first');
    expect(queue.dequeue()!.operation.label).toBe('second');
    expect(queue.dequeue()!.operation.label).toBe('third');
  });

  test('interactive message preempts queued heartbeat', () => {
    queue.enqueue(makeOp({ label: 'heartbeat', priority: OperationPriority.HEARTBEAT }));
    queue.enqueue(makeOp({ label: 'scheduled', priority: OperationPriority.SCHEDULED }));
    // User message arrives after background work is queued
    queue.enqueue(makeOp({ label: 'human', priority: OperationPriority.INTERACTIVE }));

    expect(queue.dequeue()!.operation.label).toBe('human');
  });

  // ── Observability ─────────────────────────────────────────────────────────

  test('peek returns operation summaries without dequeuing', () => {
    queue.enqueue(makeOp({ label: 'op-a', priority: OperationPriority.INTERACTIVE }));
    queue.enqueue(makeOp({ label: 'op-b', priority: OperationPriority.SCHEDULED }));

    const peeked = queue.peek();
    expect(peeked).toHaveLength(2);
    expect(peeked[0].label).toBe('op-a');
    expect(peeked[1].label).toBe('op-b');
    expect(queue.depth).toBe(2); // Still there
  });

  test('oldestAge returns 0 for empty queue', () => {
    expect(queue.oldestAge()).toBe(0);
  });

  test('oldestAge returns positive value for queued items', async () => {
    queue.enqueue(makeOp());
    // Small delay to ensure measurable age
    await new Promise((r) => setTimeout(r, 10));
    expect(queue.oldestAge()).toBeGreaterThan(0);
  });

  // ── Rejection ─────────────────────────────────────────────────────────────

  test('rejectAll rejects all pending promises and empties queue', async () => {
    const p1 = queue.enqueue(makeOp({ label: 'op-1' }));
    const p2 = queue.enqueue(makeOp({ label: 'op-2' }));

    queue.rejectAll('shutdown');

    await expect(p1).rejects.toThrow('shutdown');
    await expect(p2).rejects.toThrow('shutdown');
    expect(queue.isEmpty).toBe(true);
  });

  // ── Promise resolution ────────────────────────────────────────────────────

  test('enqueue returns a promise that can be externally resolved', async () => {
    const promise = queue.enqueue(makeOp());
    const entry = queue.dequeue()!;

    const result = {
      operationId: entry.operation.id,
      sessionKey: 'test',
      response: 'hello',
      status: 'complete' as const,
    };
    entry.resolve(result);

    const resolved = await promise;
    expect(resolved.response).toBe('hello');
  });

  test('enqueue returns a promise that can be externally rejected', async () => {
    const promise = queue.enqueue(makeOp());
    const entry = queue.dequeue()!;

    entry.reject(new Error('boom'));

    await expect(promise).rejects.toThrow('boom');
  });
});
