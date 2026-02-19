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
 *
 * repairHistory() scans for orphaned tool_use blocks and injects synthetic
 * tool_result messages so the session can resume cleanly.
 *
 * Called by SessionManager.getOrCreate() after loading a session from disk.
 */

import type { SessionMessage, SessionToolResult } from './types.js';

/**
 * Scan a message array for orphaned tool_use blocks and inject synthetic
 * tool_result messages to satisfy the provider's structural requirements.
 *
 * Returns the repaired array (may be the same reference if no repairs needed)
 * and a boolean indicating whether any repairs were made.
 *
 * Repair strategy:
 * - Walk the messages in order
 * - When an assistant message has toolCalls, collect all tool_use IDs
 * - Check the immediately following message(s) for matching tool_result blocks
 * - If any tool_use ID is not answered by a tool_result, inject a synthetic
 *   tool-role message with error results for the missing IDs
 * - The synthetic results use a clear error message so the model knows
 *   something went wrong (not a fake success)
 */
export function repairHistory(
  messages: SessionMessage[],
): { messages: SessionMessage[]; repaired: boolean } {
  if (messages.length === 0) return { messages, repaired: false };

  const result: SessionMessage[] = [];
  let repaired = false;

  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i]!;
    result.push(msg);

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
      result.push(syntheticMessage);
      repaired = true;
    }
  }

  return { messages: result, repaired };
}
