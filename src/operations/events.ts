/**
 * src/operations/events.ts
 *
 * Bus events for operation lifecycle observability.
 */

import { BaseEvent } from '../core/events.js';
import type { Operation, OperationResult } from './types.js';

/** Emitted when an operation begins execution */
export class OperationStartEvent extends BaseEvent {
  static readonly eventName = 'OperationStart';

  constructor(
    readonly operation: Operation,
    readonly sessionKey: string,
  ) {
    super('executor', sessionKey);
  }
}

/** Emitted when an operation completes successfully */
export class OperationCompleteEvent extends BaseEvent {
  static readonly eventName = 'OperationComplete';

  constructor(
    readonly operation: Operation,
    readonly result: OperationResult,
  ) {
    super('executor', result.sessionKey);
  }
}

/** Emitted when an operation fails */
export class OperationErrorEvent extends BaseEvent {
  static readonly eventName = 'OperationError';

  constructor(
    readonly operation: Operation,
    readonly error: unknown,
    sessionKey?: string,
  ) {
    super('executor', sessionKey);
  }
}

/** Emitted when queue depth exceeds soft threshold — cross-mesh backpressure */
export class BackpressureEvent extends BaseEvent {
  static readonly eventName = 'Backpressure';

  constructor(
    readonly peerId: string,
    readonly queueDepth: number,
    readonly activeOperations: number,
    readonly maxConcurrent: number,
    readonly message: string,
  ) {
    super('executor');
  }
}
