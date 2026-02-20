/**
 * src/sessions/compactor.ts
 *
 * v3 compaction strategy for Eta sessions.
 *
 * Key insight: In agent sessions, 90-95% of token usage is tool call/result
 * pairs (exec outputs, file reads, search results). The model processes these,
 * produces a text response, and the raw tool output is never needed again.
 *
 * CRITICAL (v3): Processed tool sequences are DELETED entirely — no stubs.
 * v2 left "[Tool: exec(...) — N tokens compacted]" stubs as assistant messages.
 * The model learned this pattern and began generating fake stubs as text output
 * instead of making real tool calls — a compaction-induced hallucination bug.
 * Stubs are indistinguishable from model text, so the model mimics them.
 * Fix: just drop the tool sequences. The model's text response that followed
 * already captured the meaningful output. No trace = no mimicry.
 *
 * Strategy:
 * 1. Separate system prompt (first message if role=system)
 * 2. **Delete processed tool sequences** — once the model has responded
 *    with a text message after a tool sequence, the full tool I/O is removed.
 *    Only the model's text responses and user messages survive.
 * 3. Walk messages newest-to-oldest within the overhead-aware budget
 * 4. Summarise everything that didn't make the cut via a cheap model call
 * 5. Reassemble: [system?, summary, ...preserved]
 * 6. Emit SessionCompactedEvent
 *
 * Tool deletion is the primary compaction mechanism. The budget walk + summary
 * is a secondary safety net for long sessions.
 *
 * What NOT to do here:
 * - No significance scoring (M12)
 * - No agent review of the summary (M12)
 * - No embedding-based recall (M10)
 * - NO STUBS — never put tool-like text in assistant messages
 */

import { EventBus, messageToText } from '../core/index.js';
import { SessionCompactedEvent } from './session-events.js';
import { TokenEstimator } from './token-estimator.js';
import type { Session, SessionMessage, SessionConfig, CompactionResult } from './types.js';
import type { ModelRouter } from '../providers/index.js';

// ─── Compactor ────────────────────────────────────────────────────────────────

export class Compactor {
  private readonly estimator: TokenEstimator;

  constructor(
    private readonly bus: EventBus,
    private readonly config: SessionConfig,
  ) {
    this.estimator = new TokenEstimator();
  }

  /**
   * Compact a session in place.
   *
   * Mutates session.messages. After this call:
   * - Processed tool pairs are replaced with lightweight stubs
   * - Oldest messages beyond the budget are summarised
   * - session.messages = [system?, summaryMsg?, ...preserved]
   * - SessionCompactedEvent is emitted on the bus
   */
  async compact(session: Session, router: ModelRouter): Promise<CompactionResult> {
    const { messages } = session;

    // Nothing to compact if history is tiny
    if (messages.length <= 1) {
      return { summary: '', removedCount: 0, preservedCount: messages.length };
    }

    // ── Step 1: Separate system prompt ──────────────────────────────────────

    let systemMessage: SessionMessage | undefined;
    let body: SessionMessage[];

    if (messages[0].role === 'system') {
      systemMessage = messages[0];
      body = messages.slice(1);
    } else {
      body = [...messages];
    }

    const originalCount = body.length;

    // ── Step 2: Delete processed tool sequences ──────────────────────────────
    //
    // A "processed" tool sequence is:
    //   assistant(toolCalls) → tool(toolResults) → ... → assistant(text, no toolCalls)
    //                                                  or user (new turn)
    //
    // The final assistant text or next user message proves the model already
    // consumed the tool results. The full tool I/O is DELETED — no stubs.
    //
    // v2 left stubs like "[Tool: exec(...) — N tokens compacted]" which the
    // model learned to mimic, generating fake tool outputs as text instead of
    // making real tool calls. Deleting entirely prevents this.
    //
    // We preserve the LAST tool sequence (the one the model might still be
    // mid-processing) and all conversation messages.

    body = this.deleteProcessedTools(body);

    // ── Step 3: Budget walk ─────────────────────────────────────────────────
    //
    // After tool collapsing, the message list is dramatically smaller.
    // Now do the standard newest-to-oldest budget walk for any remaining excess.

    const overhead = session.metadata.systemPromptOverhead ?? 0;
    const availableForMessages = overhead > 0
      ? Math.max(this.config.contextWindow - overhead, this.config.contextWindow * 0.3)
      : this.config.contextWindow * 0.8;
    const recentBudget = Math.floor(availableForMessages * 0.5);

    const preserved: SessionMessage[] = [];
    let preservedTokens = 0;

    for (let i = body.length - 1; i >= 0; i--) {
      const msg = body[i];
      if (preservedTokens + msg.tokenEstimate > recentBudget) break;
      preserved.unshift(msg);
      preservedTokens += msg.tokenEstimate;
    }

    const toSummarise = body.slice(0, body.length - preserved.length);

    // ── Step 4: Generate summary if needed ──────────────────────────────────

    let summaryText = '';
    if (toSummarise.length > 0) {
      summaryText = await this.generateSummary(toSummarise, router);
    }

    // ── Step 5: Reassemble ─────────────────────────────────────────────────

    const rebuilt: SessionMessage[] = [];
    if (systemMessage !== undefined) rebuilt.push(systemMessage);

    if (summaryText) {
      const summaryMessage: SessionMessage = {
        id: crypto.randomUUID(),
        role: 'system',
        content: `[Conversation summary — ${toSummarise.length} earlier messages compacted]\n\n${summaryText}`,
        timestamp: Date.now(),
        tokenEstimate: this.estimator.estimate(summaryText),
      };
      rebuilt.push(summaryMessage);
    }

    rebuilt.push(...preserved);

    // Mutate in place
    session.messages.splice(0, session.messages.length, ...rebuilt);

    // ── Step 6: Emit event ──────────────────────────────────────────────────

    const removedCount = originalCount - preserved.length;
    const result: CompactionResult = {
      summary: summaryText,
      removedCount,
      preservedCount: preserved.length,
    };

    this.bus.emitSync(
      new SessionCompactedEvent(
        session.key,
        summaryText,
        result.removedCount,
        result.preservedCount,
        'compactor',
      ),
    );

    return result;
  }

  // ─── Tool Deletion ───────────────────────────────────────────────────────────

  /**
   * Delete processed tool call/result sequences entirely.
   *
   * Walks the message list and identifies "processed" tool sequences — where
   * the model made tool calls, received results, and then produced a text
   * response (proving it consumed the results). The full tool I/O is REMOVED.
   *
   * NO STUBS ARE LEFT. v2 left stubs like "[Tool: exec(...) — N tokens compacted]"
   * as assistant-role messages. The model learned this pattern and began generating
   * fake tool output as text instead of making real tool calls. This was a
   * compaction-induced hallucination that resulted in the model confidently
   * reporting fabricated command outputs. Deleting entirely prevents mimicry.
   *
   * The model's text response that followed the tool sequence already captures
   * the meaningful information. The raw tool I/O is dead weight.
   *
   * The most recent unprocessed tool sequence is kept intact (the model may
   * still need those results for its current reasoning).
   *
   * Returns a new array — does not mutate the input.
   */
  private deleteProcessedTools(body: SessionMessage[]): SessionMessage[] {
    // First pass: identify tool sequence boundaries.
    // A sequence is: assistant(toolCalls) [→ tool]* → terminal
    // where terminal = assistant(text, no toolCalls) or user message.

    interface ToolSequence {
      /** Index of the assistant message that initiated tool calls */
      startIdx: number;
      /** Index of the last tool result message in this sequence */
      endIdx: number;
      /** Whether a text response or user message follows (= model consumed results) */
      processed: boolean;
    }

    const sequences: ToolSequence[] = [];
    let i = 0;

    while (i < body.length) {
      const msg = body[i];

      // Look for assistant messages with tool calls
      if (msg.role === 'assistant' && msg.toolCalls && msg.toolCalls.length > 0) {
        const seq: ToolSequence = {
          startIdx: i,
          endIdx: i,
          processed: false,
        };

        // Consume subsequent tool result messages
        let j = i + 1;
        while (j < body.length && body[j].role === 'tool') {
          seq.endIdx = j;
          j++;
        }

        // Check if the next message is a "terminal" — proof the model consumed results.
        // Terminal = assistant with text (no tool calls), or a user message.
        // Also terminal: another assistant with tool calls (the model saw results,
        // decided to make MORE calls — still means the previous results were consumed).
        if (j < body.length) {
          const next = body[j];
          if (next.role === 'user') {
            seq.processed = true;
          } else if (next.role === 'assistant') {
            seq.processed = true;
          }
        }
        // If j === body.length, this is the LAST sequence — no terminal yet.
        // Leave it unprocessed (model might still need the raw results).

        sequences.push(seq);
        i = j; // skip past the tool results
      } else {
        i++;
      }
    }

    // If no sequences found, nothing to delete
    if (sequences.length === 0) return body;

    // Build a set of indices to delete
    const toDelete = new Set<number>();
    for (const seq of sequences) {
      if (seq.processed) {
        for (let k = seq.startIdx; k <= seq.endIdx; k++) {
          toDelete.add(k);
        }
      }
    }

    // Rebuild the message list, skipping deleted indices
    return body.filter((_, idx) => !toDelete.has(idx));
  }

  // ─── Summary Generation ───────────────────────────────────────────────────────

  /**
   * Call the model router to summarise a list of messages.
   *
   * Uses a simple, focused prompt that preserves high-signal content:
   * decisions, commitments, unresolved questions, emotional context.
   *
   * The model used is whatever ModelRouter.route selects for 'summary-default'.
   * Callers can configure the router to point this at a cheap/fast model.
   */
  private async generateSummary(
    messages: SessionMessage[],
    router: ModelRouter,
  ): Promise<string> {
    const conversationText = messages
      .map(m => `[${m.role.toUpperCase()}]: ${messageToText(m.content)}`)
      .join('\n\n');

    const prompt =
      'Summarize this conversation, preserving: key decisions, commitments, ' +
      'unresolved questions, emotional context.\n\n' +
      conversationText;

    try {
      const result = await router.route({
        model: 'summary-default',
        messages: [{ role: 'user', content: prompt }],
      });
      return result.content;
    } catch (err) {
      // Compaction failure should not crash the session — emit a minimal summary
      console.error('[Compactor] Summary generation failed:', err);
      return `[${messages.length} earlier messages — summary generation failed]`;
    }
  }
}
