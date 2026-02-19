/**
 * src/sessions/compactor.ts
 *
 * v2 compaction strategy for Eta sessions.
 *
 * Key insight: In agent sessions, 90-95% of token usage is tool call/result
 * pairs (exec outputs, file reads, search results). The model processes these,
 * produces a text response, and the raw tool output is never needed again.
 *
 * Strategy:
 * 1. Separate system prompt (first message if role=system)
 * 2. **Collapse processed tool pairs to stubs** — once the model has responded
 *    with a text message after a tool sequence, the full tool I/O is replaced
 *    with a compact stub: "[Used read on compactor.ts — 180 lines, 4800 tokens]"
 * 3. Walk messages newest-to-oldest within the overhead-aware budget
 * 4. Summarise everything that didn't make the cut via a cheap model call
 * 5. Reassemble: [system?, summary, ...preserved]
 * 6. Emit SessionCompactedEvent
 *
 * Tool collapsing is the primary compaction mechanism. The budget walk + summary
 * is a secondary safety net for long sessions where even the stubs accumulate.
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

    // ── Step 2: Collapse processed tool pairs ───────────────────────────────
    //
    // A "processed" tool sequence is:
    //   assistant(toolCalls) → tool(toolResults) → ... → assistant(text, no toolCalls)
    //                                                  or user (new turn)
    //
    // The final assistant text or next user message proves the model already
    // consumed the tool results. The full tool I/O can be replaced with stubs.
    //
    // We preserve the LAST tool sequence (the one the model might still be
    // mid-processing) and all conversation messages.

    body = this.collapseProcessedTools(body);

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

  // ─── Tool Collapsing ────────────────────────────────────────────────────────

  /**
   * Replace processed tool call/result pairs with lightweight stubs.
   *
   * Walks the message list and identifies "processed" tool sequences — where
   * the model made tool calls, received results, and then produced a text
   * response (proving it consumed the results). The full tool I/O is replaced
   * with a single assistant message containing a brief stub.
   *
   * The most recent unprocessed tool sequence is kept intact (the model may
   * still need those results for its current reasoning).
   *
   * Returns a new array — does not mutate the input.
   */
  private collapseProcessedTools(body: SessionMessage[]): SessionMessage[] {
    // First pass: identify tool sequence boundaries.
    // A sequence is: assistant(toolCalls) [→ tool]* → terminal
    // where terminal = assistant(text, no toolCalls) or user message.

    interface ToolSequence {
      /** Index of the assistant message that initiated tool calls */
      startIdx: number;
      /** Index of the last tool result message in this sequence */
      endIdx: number;
      /** Tool calls made in this sequence */
      calls: Array<{ name: string; args: Record<string, unknown> }>;
      /** Token count of the full sequence (assistant + tool messages) */
      totalTokens: number;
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
          calls: msg.toolCalls.map(tc => ({ name: tc.name, args: tc.arguments })),
          totalTokens: msg.tokenEstimate,
          processed: false,
        };

        // Consume subsequent tool result messages
        let j = i + 1;
        while (j < body.length && body[j].role === 'tool') {
          seq.endIdx = j;
          seq.totalTokens += body[j].tokenEstimate;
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
            // Any assistant message after tool results means the model processed them.
            // It either responded with text OR made more tool calls (chaining).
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

    // If no sequences found, nothing to collapse
    if (sequences.length === 0) return body;

    // Second pass: rebuild the message list, replacing processed sequences with stubs.
    const result: SessionMessage[] = [];
    let bodyIdx = 0;

    for (const seq of sequences) {
      // Copy everything before this sequence
      while (bodyIdx < seq.startIdx) {
        result.push(body[bodyIdx]);
        bodyIdx++;
      }

      if (seq.processed) {
        // Replace with a stub
        const stub = this.buildToolStub(seq.calls, seq.totalTokens);
        result.push(stub);
      } else {
        // Keep the full sequence (most recent, unprocessed)
        for (let k = seq.startIdx; k <= seq.endIdx; k++) {
          result.push(body[k]);
        }
      }

      bodyIdx = seq.endIdx + 1;
    }

    // Copy anything remaining after the last sequence
    while (bodyIdx < body.length) {
      result.push(body[bodyIdx]);
      bodyIdx++;
    }

    return result;
  }

  /**
   * Build a compact stub message summarizing a tool sequence.
   *
   * Format: "[Used tool1(key_arg), tool2(key_arg) — N tokens recovered]"
   * The stub preserves WHAT was done but not the raw output.
   */
  private buildToolStub(
    calls: Array<{ name: string; args: Record<string, unknown> }>,
    totalTokens: number,
  ): SessionMessage {
    const callSummaries = calls.map(c => {
      const keyArg = this.extractKeyArg(c.name, c.args);
      return keyArg ? `${c.name}(${keyArg})` : c.name;
    });

    // Deduplicate repeated tool names for readability
    // e.g. "exec, exec, exec" → "exec ×3"
    const counts = new Map<string, number>();
    for (const s of callSummaries) {
      counts.set(s, (counts.get(s) ?? 0) + 1);
    }
    const deduped = [...counts.entries()].map(([name, count]) =>
      count > 1 ? `${name} ×${count}` : name,
    );

    const text = `[Tool: ${deduped.join(', ')} — ${totalTokens} tokens compacted]`;

    return {
      id: crypto.randomUUID(),
      role: 'assistant',
      content: text,
      timestamp: Date.now(),
      tokenEstimate: this.estimator.estimate(text),
    };
  }

  /**
   * Extract the most informative argument from a tool call for the stub.
   * Returns a short string, or null if no good candidate.
   */
  private extractKeyArg(toolName: string, args: Record<string, unknown>): string | null {
    // Map of tool names to their most informative argument
    const keyArgMap: Record<string, string[]> = {
      exec: ['command'],
      read: ['path'],
      write: ['path'],
      edit: ['path'],
      web_search: ['query'],
      web_fetch: ['url'],
      pty_send: ['name', 'input'],
      pty_read: ['name'],
      pty_create: ['name'],
      memory_read: ['path'],
      memory_write: ['path'],
      memory_search: ['query'],
      message: ['action', 'target'],
      image: ['path', 'url'],
      subagent_spawn: ['label'],
    };

    const candidates = keyArgMap[toolName] ?? Object.keys(args).slice(0, 1);

    for (const key of candidates) {
      const val = args[key];
      if (val !== undefined && val !== null) {
        const str = String(val);
        // Truncate long values (e.g. long commands)
        return str.length > 60 ? str.slice(0, 57) + '...' : str;
      }
    }

    return null;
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
