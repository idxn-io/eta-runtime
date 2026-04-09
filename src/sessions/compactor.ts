/**
 * src/sessions/compactor.ts
 *
 * v4 compaction strategy for Eta sessions.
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
 * NEW (v4): Narrative layering — four-tier memory model inspired by how human
 * memory actually works:
 *   1. Full fidelity — recent window, complete messages
 *   2. One-liners — "[Role] said X" attribution claims, cheap positional awareness
 *   3. Narrative — one-liners composed into a story paragraph
 *   4. Gone — dropped entirely
 *
 * Each layer compresses the one above it. Multi-party conversations that break
 * flat compaction become one paragraph about what happened. The narrative tier
 * captures *flow* — who influenced who, what changed — which flat summaries lose.
 *
 * Strategy:
 * 1. Separate system prompt (first message if role=system)
 * 2. **Delete processed tool sequences** — once the model has responded
 *    with a text message after a tool sequence, the full tool I/O is removed.
 *    Only the model's text responses and user messages survive.
 * 3. **Narrative layering** — messages outside the recent window are reduced
 *    to one-liners, then trailing one-liners are narrated into a story.
 * 4. Walk messages newest-to-oldest within the overhead-aware budget
 * 5. Summarise anything still over budget via a cheap model call (safety net)
 * 6. Reassemble: [system?, narrative?, one-liners?, ...preserved]
 * 7. Emit SessionCompactedEvent
 *
 * What NOT to do here:
 * - No significance scoring (M12)
 * - No agent review of the summary (M12)
 * - No embedding-based recall (M10)
 * - NO STUBS — never put tool-like text in assistant messages
 */

import { EventBus, messageToText } from '../core/index.js';
import { SessionCompactedEvent, SessionPreCompactionEvent } from './session-events.js';
import { TokenEstimator } from './token-estimator.js';
import type { Session, SessionMessage, SessionConfig, CompactionResult } from './types.js';
import type { ModelRouter } from '../providers/index.js';

// ─── Constants ────────────────────────────────────────────────────────────────

/** How many messages to keep at full fidelity before one-lining the rest */
const FULL_FIDELITY_WINDOW = 30;

/** How many one-liners to keep before narrating them */
const ONE_LINER_WINDOW = 50;

/** Model alias for cheap compaction calls (one-liners + narration) */
const COMPACTION_MODEL = 'summary-default';

/** Haiku 4.5 pricing (USD per token) — update if model changes */
const PRICE_PER_INPUT_TOKEN = 1.00 / 1_000_000;   // $1.00/M
const PRICE_PER_OUTPUT_TOKEN = 5.00 / 1_000_000;   // $5.00/M
const PRICE_PER_CACHE_READ_TOKEN = 0.10 / 1_000_000; // $0.10/M

/** Running cost tracker for a single compaction pass */
interface CompactionCost {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  calls: number;
}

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
   * - Processed tool pairs are deleted
   * - Old messages are layered: narrative → one-liners → full fidelity
   * - session.messages = [system?, narrative?, one-liners?, ...preserved]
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

    body = this.deleteProcessedTools(body);

    // ── Step 2.5: Pre-compaction retain ────────────────────────────────────
    //
    // Before narrative layering compresses older messages, emit them for
    // long-term memory retention (e.g. Hindsight). The messages here are
    // clean text — tool sequences already removed, just user/assistant
    // conversation. Subscribers retain the full content asynchronously;
    // the compactor doesn't wait for them.

    if (body.length > FULL_FIDELITY_WINDOW) {
      const olderMessages = body.slice(0, body.length - FULL_FIDELITY_WINDOW);
      if (olderMessages.length > 0) {
        try {
          this.bus.emitSync(
            new SessionPreCompactionEvent(
              session.key,
              olderMessages,
              messages.length,
              'compactor',
            ),
          );
        } catch (err) {
          // Pre-compaction retain is best-effort — never block compaction
          console.warn('[Compactor] Pre-compaction event emission failed:', err);
        }
      }
    }

    // ── Step 3: Narrative layering ──────────────────────────────────────────
    //
    // After tool deletion, what remains is mostly user/assistant text.
    // Split into tiers:
    //   - Recent window (last FULL_FIDELITY_WINDOW messages) → keep verbatim
    //   - Everything before that → reduce to one-liners → narrate
    //
    // This replaces the old "budget walk + summarize leftovers" for most cases.
    // The budget walk (Step 4) remains as a safety net.

    const cost: CompactionCost = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, calls: 0 };
    const { narrative, oneLiners, fullFidelity } = await this.narrativeLayer(body, router, cost);

    // ── Step 4: Budget walk (safety net) ────────────────────────────────────
    //
    // If the full-fidelity window is still too large, trim it.
    // This should rarely fire — narrative layering handles most cases.

    const overhead = session.metadata.systemPromptOverhead ?? 0;
    const availableForMessages = overhead > 0
      ? Math.max(this.config.contextWindow - overhead, this.config.contextWindow * 0.3)
      : this.config.contextWindow * 0.8;
    const recentBudget = Math.floor(availableForMessages * 0.5);

    // Estimate tokens for narrative + one-liners prefix
    const prefixTokens =
      (narrative ? this.estimator.estimate(narrative) : 0) +
      oneLiners.reduce((s, m) => s + m.tokenEstimate, 0);

    const adjustedBudget = Math.max(recentBudget - prefixTokens, recentBudget * 0.3);

    const preserved: SessionMessage[] = [];
    let preservedTokens = 0;

    for (let i = fullFidelity.length - 1; i >= 0; i--) {
      const msg = fullFidelity[i];
      if (preservedTokens + msg.tokenEstimate > adjustedBudget) break;
      preserved.unshift(msg);
      preservedTokens += msg.tokenEstimate;
    }

    // ── Tool pair integrity at preservation boundary ──────────────────────
    // The budget walk may split an assistant(tool_use) / tool(tool_result) pair
    // across the boundary. This creates an orphaned tool_use in the preserved
    // window that triggers Anthropic 400 errors. Fix: if the oldest preserved
    // message is a tool_result, pull in the preceding assistant. If the oldest
    // preserved message is an assistant with tool_use but the next isn't a
    // matching tool_result (it was cut), drop the orphaned assistant.
    if (preserved.length > 0 && preserved.length < fullFidelity.length) {
      const boundaryIdx = fullFidelity.length - preserved.length;
      const oldest = preserved[0];

      if (oldest.role === 'tool' && oldest.toolResults && oldest.toolResults.length > 0) {
        // Tool result at boundary — pull in the preceding assistant if it has tool_use
        const preceding = fullFidelity[boundaryIdx - 1];
        if (preceding && preceding.role === 'assistant' && preceding.toolCalls && preceding.toolCalls.length > 0) {
          preserved.unshift(preceding);
          preservedTokens += preceding.tokenEstimate;
        }
      } else if (oldest.role === 'assistant' && oldest.toolCalls && oldest.toolCalls.length > 0) {
        // Assistant with tool_use at boundary — check if its tool_result follows
        const next = preserved.length > 1 ? preserved[1] : undefined;
        if (!next || next.role !== 'tool') {
          // Orphaned tool_use — drop it from preserved to avoid 400
          preserved.shift();
          preservedTokens -= oldest.tokenEstimate;
        }
      }
    }

    // Anything that didn't make the full-fidelity cut AND isn't already
    // covered by narrative/one-liners gets a fallback summary
    const uncovered = fullFidelity.slice(0, fullFidelity.length - preserved.length);
    let fallbackSummary = '';
    if (uncovered.length > 0) {
      fallbackSummary = await this.generateSummary(uncovered, router, cost);
    }

    // ── Step 5: Reassemble ─────────────────────────────────────────────────

    const rebuilt: SessionMessage[] = [];
    if (systemMessage !== undefined) rebuilt.push(systemMessage);

    // Narrative layer — the "story so far"
    if (narrative) {
      rebuilt.push({
        id: crypto.randomUUID(),
        role: 'system',
        content: `[Conversation narrative — earlier messages]\n\n${narrative}`,
        timestamp: Date.now(),
        tokenEstimate: this.estimator.estimate(narrative),
      });
    }

    // One-liner layer — recent positional awareness
    if (oneLiners.length > 0) {
      const oneLinerText = oneLiners.map(m => messageToText(m.content)).join('\n');
      rebuilt.push({
        id: crypto.randomUUID(),
        role: 'system',
        content: `[Recent conversation gist — ${oneLiners.length} messages]\n\n${oneLinerText}`,
        timestamp: Date.now(),
        tokenEstimate: this.estimator.estimate(oneLinerText),
      });
    }

    // Fallback summary for anything that slipped through
    if (fallbackSummary) {
      rebuilt.push({
        id: crypto.randomUUID(),
        role: 'system',
        content: `[Conversation summary — ${uncovered.length} messages compacted]\n\n${fallbackSummary}`,
        timestamp: Date.now(),
        tokenEstimate: this.estimator.estimate(fallbackSummary),
      });
    }

    // Full fidelity — the recent window
    rebuilt.push(...preserved);

    // Mutate in place
    session.messages.splice(0, session.messages.length, ...rebuilt);

    // ── Step 6: Emit event ──────────────────────────────────────────────────

    const removedCount = originalCount - preserved.length;
    const summaryText = narrative || fallbackSummary || '';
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

    // ── Cost logging ────────────────────────────────────────────────────────
    if (cost.calls > 0) {
      const inputCost = cost.inputTokens * PRICE_PER_INPUT_TOKEN;
      const outputCost = cost.outputTokens * PRICE_PER_OUTPUT_TOKEN;
      const cacheCost = cost.cacheReadTokens * PRICE_PER_CACHE_READ_TOKEN;
      const totalCost = inputCost + outputCost + cacheCost;

      console.log(
        `[Compactor] session=${session.key} ` +
        `calls=${cost.calls} ` +
        `in=${cost.inputTokens} out=${cost.outputTokens} cache=${cost.cacheReadTokens} ` +
        `cost=${totalCost.toFixed(4)} ` +
        `(in=${inputCost.toFixed(4)} out=${outputCost.toFixed(4)}` +
        `${cacheCost > 0 ? ` cache=${cacheCost.toFixed(4)}` : ''}) ` +
        `removed=${result.removedCount} preserved=${result.preservedCount}`,
      );
    }

    return result;
  }

  // ─── Narrative Layering ──────────────────────────────────────────────────────

  /**
   * Split messages into three tiers and compress the older ones.
   *
   * Returns:
   * - narrative: a story paragraph covering the oldest messages (or null)
   * - oneLiners: system messages containing "[Role] said X" lines
   * - fullFidelity: recent messages to keep verbatim
   */
  private async narrativeLayer(
    body: SessionMessage[],
    router: ModelRouter,
    cost: CompactionCost,
  ): Promise<{
    narrative: string | null;
    oneLiners: SessionMessage[];
    fullFidelity: SessionMessage[];
  }> {
    // Not enough messages to bother with layering
    if (body.length <= FULL_FIDELITY_WINDOW) {
      return { narrative: null, oneLiners: [], fullFidelity: body };
    }

    // Split: everything before the recent window needs compression.
    // LOCK-AWARE: If an active lock zone starts before the normal fidelity
    // boundary, extend the boundary back to include the entire lock zone.
    // This ensures coding context survives compaction intact.
    let recentStart = body.length - FULL_FIDELITY_WINDOW;
    const lockZones = this.findActiveLockZones(body);
    for (const zone of lockZones) {
      if (zone.start < recentStart) {
        recentStart = zone.start;
        console.log(
          `[Compactor] Lock zone extends fidelity window: ` +
          `start=${zone.start} (${body.length - zone.start} messages preserved)`,
        );
      }
    }

    const olderMessages = body.slice(0, recentStart);
    const fullFidelity = body.slice(recentStart);

    // If lock zones pushed the fidelity window all the way back, nothing to compress
    if (olderMessages.length === 0) {
      return { narrative: null, oneLiners: [], fullFidelity };
    }

    // Generate one-liners for the older messages
    const oneLinerTexts = await this.generateOneLiners(olderMessages, router, cost);

    // Split one-liners: older ones get narrated, recent ones stay as-is
    let narrative: string | null = null;
    let keptOneLiners: string[];

    if (oneLinerTexts.length > ONE_LINER_WINDOW) {
      // Narrate the oldest one-liners into a story paragraph
      const toNarrate = oneLinerTexts.slice(0, oneLinerTexts.length - ONE_LINER_WINDOW);
      keptOneLiners = oneLinerTexts.slice(oneLinerTexts.length - ONE_LINER_WINDOW);
      narrative = await this.generateNarrative(toNarrate, router, cost);
    } else {
      keptOneLiners = oneLinerTexts;
    }

    // Convert kept one-liners to SessionMessage format
    const oneLinerMessages: SessionMessage[] = keptOneLiners.length > 0
      ? [{
          id: crypto.randomUUID(),
          role: 'system' as const,
          content: keptOneLiners.join('\n'),
          timestamp: Date.now(),
          tokenEstimate: this.estimator.estimate(keptOneLiners.join('\n')),
        }]
      : [];

    return { narrative, oneLiners: oneLinerMessages, fullFidelity };
  }

  /**
   * Reduce a batch of messages to one-liner attributions.
   *
   * Input:  Full messages
   * Output: ["[User] Asked about the term sheet structure",
   *          "[Assistant] Proposed 10% convertible note instead of revenue share", ...]
   *
   * Uses a cheap model (Haiku) for extraction.
   */
  private async generateOneLiners(
    messages: SessionMessage[],
    router: ModelRouter,
    cost: CompactionCost,
  ): Promise<string[]> {
    // Build the conversation text for the model
    const conversationText = messages
      .map(m => `[${m.role.toUpperCase()}]: ${messageToText(m.content)}`)
      .join('\n\n');

    const prompt =
      'Reduce each message in this conversation to a single attribution line.\n' +
      'Format: [Role] Core claim or action in one sentence.\n' +
      'Preserve: who said what, key decisions, specific values/numbers, disagreements.\n' +
      'Drop: filler, pleasantries, hedging, restated context.\n' +
      'One line per message. No blank lines. No numbering.\n\n' +
      conversationText;

    try {
      const result = await router.route({
        model: COMPACTION_MODEL,
        messages: [{ role: 'user', content: prompt }],
      });
      this.trackCost(cost, result.usage);
      // Split into lines, filter empties
      return result.content.split('\n').filter((line: string) => line.trim().length > 0);
    } catch (err) {
      console.error('[Compactor] One-liner generation failed:', err);
      // Fallback: mechanical extraction (first 100 chars of each message)
      return messages.map(m => {
        const text = messageToText(m.content);
        const truncated = text.length > 100 ? text.slice(0, 100) + '...' : text;
        return `[${m.role.charAt(0).toUpperCase() + m.role.slice(1)}] ${truncated}`;
      });
    }
  }

  /**
   * Compose a batch of one-liner attributions into a narrative paragraph.
   *
   * Input:  ["[User] Asked about X", "[Assistant] Proposed Y", ...]
   * Output: "The conversation began with the user asking about X. The assistant
   *          proposed Y, which led to a discussion about Z..."
   *
   * Uses a cheap model (Haiku) for composition.
   */
  private async generateNarrative(
    oneLiners: string[],
    router: ModelRouter,
    cost: CompactionCost,
  ): Promise<string> {
    const prompt =
      'Compose these conversation notes into a brief narrative paragraph.\n' +
      'Write it as a story of what happened — who said what, how the conversation flowed,\n' +
      'what decisions were reached. Preserve specific values, names, and commitments.\n' +
      'Keep it concise but complete. One or two paragraphs max.\n\n' +
      oneLiners.join('\n');

    try {
      const result = await router.route({
        model: COMPACTION_MODEL,
        messages: [{ role: 'user', content: prompt }],
      });
      this.trackCost(cost, result.usage);
      return result.content;
    } catch (err) {
      console.error('[Compactor] Narrative generation failed:', err);
      // Fallback: just join the one-liners as-is
      return oneLiners.join('\n');
    }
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
   * LOCK-AWARE (v4.1): Tool sequences within an active lock zone (between a
   * lock_claim call and its lock_release, or end-of-history if not yet released)
   * are preserved at full fidelity. This prevents the compactor from destroying
   * coding context mid-session — file contents, grep results, test outputs that
   * the agent needs to maintain continuity across compaction boundaries.
   * Once lock_release is called, those sequences become eligible for deletion.
   *
   * Returns a new array — does not mutate the input.
   */
  private deleteProcessedTools(body: SessionMessage[]): SessionMessage[] {
    // ── Build lock zones ──────────────────────────────────────────────────
    // A lock zone is a range of message indices between lock_claim and
    // lock_release tool calls. Active zones (no release) extend to the end.
    const lockZones = this.findActiveLockZones(body);

    interface ToolSequence {
      startIdx: number;
      endIdx: number;
      processed: boolean;
    }

    const sequences: ToolSequence[] = [];
    let i = 0;

    while (i < body.length) {
      const msg = body[i];

      if (msg.role === 'assistant' && msg.toolCalls && msg.toolCalls.length > 0) {
        const seq: ToolSequence = {
          startIdx: i,
          endIdx: i,
          processed: false,
        };

        let j = i + 1;
        while (j < body.length && body[j].role === 'tool') {
          seq.endIdx = j;
          j++;
        }

        if (j < body.length) {
          const next = body[j];
          if (next.role === 'user' || next.role === 'assistant') {
            seq.processed = true;
          }
        }

        sequences.push(seq);
        i = j;
      } else {
        i++;
      }
    }

    if (sequences.length === 0) return body;

    const toDelete = new Set<number>();
    for (const seq of sequences) {
      if (seq.processed && !this.isInActiveLockZone(seq.startIdx, lockZones)) {
        for (let k = seq.startIdx; k <= seq.endIdx; k++) {
          toDelete.add(k);
        }
      }
    }

    return body.filter((_, idx) => !toDelete.has(idx));
  }

  // ─── Lock Zone Detection ────────────────────────────────────────────────────

  /**
   * Scan message history for lock_claim / lock_release tool call pairs
   * and return index ranges for active (unreleased) lock zones.
   *
   * A lock zone starts at the message index of a lock_claim tool call
   * and ends at the message index of the corresponding lock_release,
   * or extends to Infinity if the lock hasn't been released yet.
   *
   * Only active (unreleased) zones protect tool sequences from deletion.
   * Released zones have served their purpose — the agent finished the work.
   */
  private findActiveLockZones(body: SessionMessage[]): Array<{ start: number; end: number }> {
    const zones: Array<{ start: number; end: number; released: boolean }> = [];

    for (let i = 0; i < body.length; i++) {
      const msg = body[i];
      if (msg.role !== 'assistant' || !msg.toolCalls) continue;

      for (const tc of msg.toolCalls) {
        if (tc.name === 'lock_claim') {
          zones.push({ start: i, end: Infinity, released: false });
        } else if (tc.name === 'lock_release') {
          // Close the most recent unreleased zone
          for (let z = zones.length - 1; z >= 0; z--) {
            if (!zones[z].released) {
              zones[z].end = i;
              zones[z].released = true;
              break;
            }
          }
        }
      }
    }

    // Return only active (unreleased) zones
    return zones.filter(z => !z.released);
  }

  /**
   * Check if a message index falls within any active lock zone.
   */
  private isInActiveLockZone(
    idx: number,
    zones: Array<{ start: number; end: number }>,
  ): boolean {
    return zones.some(z => idx >= z.start && idx <= z.end);
  }

  // ─── Summary Generation (safety net) ──────────────────────────────────────

  /**
   * Fallback summary for messages that didn't fit in the budget walk
   * even after narrative layering. Should rarely fire.
   */
  private async generateSummary(
    messages: SessionMessage[],
    router: ModelRouter,
    cost: CompactionCost,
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
        model: COMPACTION_MODEL,
        messages: [{ role: 'user', content: prompt }],
      });
      this.trackCost(cost, result.usage);
      return result.content;
    } catch (err) {
      console.error('[Compactor] Summary generation failed:', err);
      return `[${messages.length} earlier messages — summary generation failed]`;
    }
  }

  // ─── Cost Tracking ────────────────────────────────────────────────────────────

  private trackCost(
    cost: CompactionCost,
    usage: { inputTokens: number; outputTokens: number; cacheReadTokens?: number },
  ): void {
    cost.inputTokens += usage.inputTokens;
    cost.outputTokens += usage.outputTokens;
    cost.cacheReadTokens += usage.cacheReadTokens ?? 0;
    cost.calls++;
  }
}
