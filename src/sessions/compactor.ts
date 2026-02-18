/**
 * src/sessions/compactor.ts
 *
 * v1 compaction strategy for Eta sessions.
 *
 * Strategy:
 * 1. Identify the system prompt (first message with role=system), if present
 * 2. Walk messages from newest to oldest, accumulating those that fit within
 *    50% of the context window (the "budget" for recent messages)
 * 3. Summarise all messages NOT in the preserved set using a cheap model call
 * 4. Replace the session history with: [system?, summary_msg, ...recent_msgs]
 * 5. Emit SessionCompactedEvent on the bus
 *
 * The model call for summarisation is injectable (ModelRouter.route) which
 * makes this trivially mockable in tests.
 *
 * Why 50%? We want recent messages to dominate and leave room for the
 * compaction summary plus head-room for the current inference request.
 * This ratio is tunable in config for future milestones.
 *
 * What NOT to do here:
 * - No significance scoring (M12)
 * - No agent review of the summary (M12)
 * - No embedding-based recall (M10)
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
   * - session.messages = [system?, summaryMsg, ...preservedRecent]
   * - SessionCompactedEvent is emitted on the bus
   *
   * Returns a CompactionResult for the caller (SessionManager) to log/inspect.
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

    // ── Step 2: Determine which recent messages to preserve ─────────────────

    // Budget: 50% of context window for preserved recent messages
    const recentBudget = Math.floor(this.config.contextWindow * 0.5);

    // Walk from newest to oldest, accumulate messages that fit the budget
    const preserved: SessionMessage[] = [];
    let preservedTokens = 0;

    for (let i = body.length - 1; i >= 0; i--) {
      const msg = body[i];
      if (preservedTokens + msg.tokenEstimate > recentBudget) break;
      preserved.unshift(msg);
      preservedTokens += msg.tokenEstimate;
    }

    // Messages to be summarised: body minus what we preserved
    const toSummarise = body.slice(0, body.length - preserved.length);

    // If everything fits, nothing to compact
    if (toSummarise.length === 0) {
      return { summary: '', removedCount: 0, preservedCount: messages.length };
    }

    // ── Step 3: Generate summary via cheap model call ────────────────────────

    const summaryText = await this.generateSummary(toSummarise, router);

    // ── Step 4: Build summary message ───────────────────────────────────────

    const summaryMessage: SessionMessage = {
      id: crypto.randomUUID(),
      role: 'system',
      content: `[Conversation summary — ${toSummarise.length} earlier messages compacted]\n\n${summaryText}`,
      timestamp: Date.now(),
      tokenEstimate: this.estimator.estimate(summaryText),
    };

    // ── Step 5: Reassemble session.messages ─────────────────────────────────

    const rebuilt: SessionMessage[] = [];
    if (systemMessage !== undefined) rebuilt.push(systemMessage);
    rebuilt.push(summaryMessage);
    rebuilt.push(...preserved);

    // Mutate in place so SessionManager's reference is updated
    session.messages.splice(0, session.messages.length, ...rebuilt);

    // ── Step 6: Emit compaction event ────────────────────────────────────────

    const result: CompactionResult = {
      summary: summaryText,
      removedCount: toSummarise.length,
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
