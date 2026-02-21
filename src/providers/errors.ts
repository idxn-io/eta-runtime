/**
 * src/providers/errors.ts
 *
 * Provider-specific error types.
 */

/**
 * Thrown when a provider rejects the request because the prompt exceeds
 * the model's context window. Carries diagnostic info so callers can
 * decide how to recover (emergency compaction, message rollback, etc.).
 */
export class ContextOverflowError extends Error {
  readonly isContextOverflow = true;

  constructor(
    /** The original provider error message */
    public readonly providerMessage: string,
    /** The model that rejected the request */
    public readonly model?: string,
  ) {
    super(`Context overflow: ${providerMessage}`);
    this.name = 'ContextOverflowError';
  }
}
