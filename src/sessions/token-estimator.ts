/**
 * src/sessions/token-estimator.ts
 *
 * Heuristic token estimator for µOrchestrator's session manager.
 *
 * Why heuristic? Accurate tokenisation requires the model-specific tokeniser
 * (tiktoken for OpenAI models, the Anthropic tokeniser for Claude, etc.). Those
 * libraries are large and add runtime dependencies we don't need for MVP.
 * The heuristic (chars / 4) is accurate to ±20% for English prose and is good
 * enough to drive compaction decisions. When we need precision, swap the
 * estimator for a tiktoken-backed implementation without changing callers.
 *
 * Design: Injectable class (no singleton). Consumers receive it via constructor
 * injection, making tests trivial (swap in a deterministic estimator).
 */

import type { SessionMessage } from './types.js';

export class TokenEstimator {
  /**
   * Estimate the number of tokens in a text string.
   *
   * Uses the 4-chars-per-token heuristic for MVP. The `model` parameter is
   * accepted now so the signature is stable when we swap in tiktoken later
   * without requiring callers to change.
   *
   * @param text   The text to estimate
   * @param model  (unused for now) Model identifier for future model-aware estimation
   * @returns      Estimated token count (always ≥ 1 for non-empty strings)
   */
  estimate(text: string, _model?: string): number {
    if (text.length === 0) return 0;
    return Math.ceil(text.length / 4);
  }

  /**
   * Sum the tokenEstimate fields across a list of messages.
   *
   * Message tokenEstimates are pre-computed at insertion time, so this is just
   * an addition loop — no text re-scanning needed.
   */
  estimateMessages(messages: SessionMessage[]): number {
    return messages.reduce((sum, msg) => sum + msg.tokenEstimate, 0);
  }
}
