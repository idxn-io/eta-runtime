/**
 * src/sessions/repair.ts
 *
 * Session history repair — fixes structural invariant violations that would
 * cause provider API errors.
 *
 * The critical invariant for Anthropic (and most tool-use APIs):
 *   Every assistant message with tool_use blocks MUST be immediately followed
 *   by a message containing tool_result blocks for ALL referenced tool_use IDs.
 *
 * This invariant breaks when:
 * - The process is killed mid-tool-execution (SIGTERM during inference loop)
 * - A restart happens while tool calls are in-flight
 * - Session persistence succeeds for the assistant message but the process dies
 *   before tool results are appended
 * - A tool execution timeout fires AFTER a crash recovery has already injected
 *   synthetic results and user messages, leaving stray tool messages later
 *
 * repairHistory() performs three passes:
 *   Pass 1: Inject synthetic tool_result for orphaned tool_use blocks
 *   Pass 2: Remove stray tool messages not immediately preceded by a matching
 *           assistant message (late-arriving results after crash recovery)
 *   Pass 3: Strip individual tool_result entries from paired tool messages
 *           when the toolCallId doesn't match any tool_use in the preceding
 *           assistant (phantom late-arriving results merged into valid messages)
 *
 * Called by SessionManager.getOrCreate() after loading a session from disk.
 */

import type { SessionMessage, SessionToolResult } from './types.js';

/**
 * Scan a message array for structural violations and repair them.
 *
 * Returns the repaired array (may be the same reference if no repairs needed)
 * and a boolean indicating whether any repairs were made.
 */
export function repairHistory(
  messages: SessionMessage[],
): { messages: SessionMessage[]; repaired: boolean } {
  if (messages.length === 0) return { messages, repaired: false };

  let repaired = false;

  // ── Pass 1: Inject synthetic tool_result for orphaned tool_use ────────────

  const pass1: SessionMessage[] = [];

  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i]!;
    pass1.push(msg);

    // Only check assistant messages that have tool calls
    if (msg.role !== 'assistant' || !msg.toolCalls || msg.toolCalls.length === 0) {
      continue;
    }

    // Collect all tool_use IDs from this assistant message
    const expectedIds = new Set(msg.toolCalls.map((tc) => tc.id));

    // Look at the next message — it should be a tool-role message with matching results
    const next = messages[i + 1];

    if (next && next.role === 'tool' && next.toolResults) {
      // Check which IDs are answered
      for (const tr of next.toolResults) {
        expectedIds.delete(tr.toolCallId);
      }
    }

    // If all IDs are accounted for, no repair needed for this pair
    if (expectedIds.size === 0) continue;

    // Orphaned tool_use IDs found — inject synthetic tool_result
    const syntheticResults: SessionToolResult[] = [];
    for (const orphanedId of expectedIds) {
      syntheticResults.push({
        toolCallId: orphanedId,
        content: 'Error: Tool execution was interrupted by a runtime restart. The tool call was not completed.',
        isError: true,
      });
    }

    // If the next message is a partial tool result (some IDs answered, some not),
    // we DON'T inject a new message — we need to patch the existing one.
    // If there's no tool message at all, inject a new one.
    if (next && next.role === 'tool' && next.toolResults) {
      // Partial: some results exist, some missing. Patch the existing tool message.
      next.toolResults.push(...syntheticResults);
      // Update the content field too (it's a JSON summary)
      const allResults = next.toolResults.map((r) => ({
        toolCallId: r.toolCallId,
        content: r.content,
      }));
      next.content = JSON.stringify(allResults);
      repaired = true;
    } else {
      // No tool result message at all — inject a synthetic one
      const syntheticMessage: SessionMessage = {
        id: crypto.randomUUID(),
        role: 'tool',
        content: JSON.stringify(
          syntheticResults.map((r) => ({
            toolCallId: r.toolCallId,
            content: r.content,
          })),
        ),
        toolResults: syntheticResults,
        timestamp: msg.timestamp + 1, // Just after the assistant message
        tokenEstimate: Math.ceil(
          syntheticResults.reduce((sum, r) => sum + r.content.length, 0) / 4,
        ),
      };
      pass1.push(syntheticMessage);
      repaired = true;
    }
  }

  // ── Pass 2: Remove stray tool messages ────────────────────────────────────
  // After crash recovery, late-arriving tool results can end up as orphaned
  // tool-role messages not immediately preceded by an assistant with matching
  // tool_use. These are structurally invalid and will cause API errors.
  //
  // Strategy: collect all tool_use IDs that are properly paired (assistant →
  // tool sequence). Any tool message whose toolResults reference IDs NOT in
  // the paired set is stray and should be removed.

  const result: SessionMessage[] = [];

  for (let i = 0; i < pass1.length; i++) {
    const msg = pass1[i]!;

    if (msg.role === 'tool' && msg.toolResults) {
      // Check: is the previous message an assistant with matching tool_use IDs?
      const prev = pass1[i - 1];
      if (prev && prev.role === 'assistant' && prev.toolCalls && prev.toolCalls.length > 0) {
        // Properly paired — keep it
        result.push(msg);
      } else {
        // Stray tool message — not preceded by a matching assistant. Drop it.
        repaired = true;
        // Don't push — effectively removes this message
      }
    } else {
      result.push(msg);
    }
  }

  // ── Pass 3: Strip phantom tool_result entries from paired tool messages ───
  // A tool message can be properly preceded by an assistant (Pass 2 keeps it)
  // but still contain extra toolResult entries that don't match the assistant's
  // tool_use IDs. This happens when a late-arriving exec timeout result gets
  // appended to an existing tool message for a different tool call.
  //
  // Strategy: for each tool message, keep only the toolResults whose
  // toolCallId appears in the preceding assistant's toolCalls. If stripping
  // leaves zero results, remove the tool message entirely.

  const pass3: SessionMessage[] = [];

  for (let i = 0; i < result.length; i++) {
    const msg = result[i]!;

    if (msg.role === 'tool' && msg.toolResults && msg.toolResults.length > 0) {
      const prev = result[i - 1];
      if (prev && prev.role === 'assistant' && prev.toolCalls && prev.toolCalls.length > 0) {
        const validIds = new Set(prev.toolCalls.map((tc) => tc.id));
        const filtered = msg.toolResults.filter((tr) => validIds.has(tr.toolCallId));

        if (filtered.length < msg.toolResults.length) {
          // Had phantom entries — repair
          repaired = true;
          if (filtered.length === 0) {
            // All results were phantom — drop the entire tool message
            continue;
          }
          // Keep only valid results
          msg.toolResults = filtered;
          msg.content = JSON.stringify(
            filtered.map((r) => ({ toolCallId: r.toolCallId, content: r.content })),
          );
          msg.tokenEstimate = Math.ceil(
            filtered.reduce((sum, r) => sum + r.content.length, 0) / 4,
          );
        }
      }
      pass3.push(msg);
    } else {
      pass3.push(msg);
    }
  }

  return { messages: pass3, repaired };
}
