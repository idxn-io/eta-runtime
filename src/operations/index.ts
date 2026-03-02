/**
 * src/operations/index.ts
 *
 * Operation Executor — unified inference management for Eta.
 */

export { OperationExecutor } from './executor.js';
export type { ExecutorConfig } from './executor.js';

export {
  OperationError,
  OperationPriority,
} from './types.js';
export type {
  Operation,
  OperationDescriptor,
  OperationResult,
  OperationStatus,
  OperationSource,
  SessionStrategy,
  DeliveryStrategy,
  SessionCleanup,
  OperationChain,
  OperationChainStep,
  ChainResult,
  OperationErrorCode,
} from './types.js';

export { OperationQueue } from './queue.js';

export {
  OperationStartEvent,
  OperationCompleteEvent,
  OperationErrorEvent,
  BackpressureEvent,
} from './events.js';

export { MetricsCollector } from './metrics.js';
export type {
  OperationMetrics,
  OperationSummary,
  LatencyStats,
  SourceStats,
} from './metrics.js';
