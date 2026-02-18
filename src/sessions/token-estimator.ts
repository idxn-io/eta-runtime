/**
 * src/sessions/token-estimator.ts
 *
 * Heuristic token estimator for Eta's session manager.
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

import type { SessionMessage, ContentPart } from './types.js';

/**
 * Approximate token cost for a single image part.
 * Anthropic charges ~1600 tokens per image regardless of size.
 * We use this as a flat estimate for all providers.
 */
const IMAGE_PART_TOKEN_ESTIMATE = 1600;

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
  estimate(content: string | ContentPart[], _model?: string): number {
    if (typeof content === 'string') {
      if (content.length === 0) return 0;
      return Math.ceil(content.length / 4);
    }
    // Multi-modal: sum text parts + flat estimate per image part
    let total = 0;
    for (const part of content) {
      if (part.type === 'text') {
        total += Math.ceil((part.text?.length ?? 0) / 4);
      } else if (part.type === 'image') {
        total += IMAGE_PART_TOKEN_ESTIMATE;
      }
    }
    return total;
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
