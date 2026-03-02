/**
 * src/operations/queue.ts
 *
 * Per-session operation queue with priority ordering.
 * Operations on the same session execute one at a time, in priority order
 * (lower number = higher priority).
 */

import type { Operation, OperationResult } from './types.js';

export interface QueueEntry {
  operation: Operation;
  resolve: (result: OperationResult) => void;
  reject: (err: Error) => void;
  enqueuedAt: number;
}

export class OperationQueue {
  private pending: QueueEntry[] = [];

  /**
   * Enqueue an operation and return a promise that resolves when it completes.
   */
  enqueue(operation: Operation): Promise<OperationResult> {
    return new Promise<OperationResult>((resolve, reject) => {
      this.pending.push({
        operation,
        resolve,
        reject,
        enqueuedAt: Date.now(),
      });
      // Sort by priority (lower = higher priority).
      // Stable sort preserves FIFO order within the same priority.
      this.pending.sort((a, b) => a.operation.priority - b.operation.priority);
    });
  }

  /**
   * Dequeue the highest-priority operation (front of the sorted array).
   */
  dequeue(): QueueEntry | undefined {
    return this.pending.shift();
  }

  /** Whether the queue has pending operations */
  get isEmpty(): boolean {
    return this.pending.length === 0;
  }

  /** Number of pending operations */
  get depth(): number {
    return this.pending.length;
  }

  /** Age (ms) of the oldest queued operation */
  oldestAge(): number {
    if (this.pending.length === 0) return 0;
    return Date.now() - this.pending[0].enqueuedAt;
  }

  /** Peek at pending operations without dequeuing (for observability) */
  peek(): ReadonlyArray<{ label: string; priority: number; age: number }> {
    const now = Date.now();
    return this.pending.map((e) => ({
      label: e.operation.label,
      priority: e.operation.priority,
      age: now - e.enqueuedAt,
    }));
  }

  /**
   * Reject all pending operations (used during shutdown).
   */
  rejectAll(reason: string): void {
    for (const entry of this.pending) {
      entry.reject(new Error(reason));
    }
    this.pending = [];
  }
}
