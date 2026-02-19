/**
 * Tests for session history repair — orphaned tool_use detection and patching.
 */

import { describe, it, expect } from 'vitest';
import { repairHistory } from '../repair.js';
import type { SessionMessage } from '../types.js';

// ─── Helpers ──────────────────────────────────────────────────────────────────

function makeMessage(
  overrides: Partial<SessionMessage> & Pick<SessionMessage, 'role'>,
): SessionMessage {
  return {
    id: crypto.randomUUID(),
    content: overrides.content ?? '',
    timestamp: overrides.timestamp ?? Date.now(),
    tokenEstimate: overrides.tokenEstimate ?? 10,
    ...overrides,
  };
}

function makeAssistantWithTools(toolCallIds: string[]): SessionMessage {
  return makeMessage({
    role: 'assistant',
    content: 'Let me check that for you.',
    toolCalls: toolCallIds.map((id) => ({
      id,
      name: 'exec',
      arguments: { command: 'echo test' },
    })),
  });
}

function makeToolResult(toolCallIds: string[]): SessionMessage {
  const toolResults = toolCallIds.map((id) => ({
    toolCallId: id,
    content: JSON.stringify({ stdout: 'test', exitCode: 0 }),
    isError: false,
  }));
  return makeMessage({
    role: 'tool',
    content: JSON.stringify(toolResults.map((r) => ({ toolCallId: r.toolCallId, content: r.content }))),
    toolResults,
  });
}

// ─── Tests ────────────────────────────────────────────────────────────────────

describe('repairHistory', () => {
  it('returns unchanged for empty history', () => {
    const { messages, repaired } = repairHistory([]);
    expect(messages).toEqual([]);
    expect(repaired).toBe(false);
  });

  it('returns unchanged for history with no tool calls', () => {
    const msgs = [
      makeMessage({ role: 'user', content: 'hello' }),
      makeMessage({ role: 'assistant', content: 'hi there' }),
    ];
    const { messages, repaired } = repairHistory(msgs);
    expect(messages).toHaveLength(2);
    expect(repaired).toBe(false);
  });

  it('returns unchanged for properly paired tool_use/tool_result', () => {
    const msgs = [
      makeMessage({ role: 'user', content: 'run something' }),
      makeAssistantWithTools(['tool_1']),
      makeToolResult(['tool_1']),
      makeMessage({ role: 'assistant', content: 'Done.' }),
    ];
    const { messages, repaired } = repairHistory(msgs);
    expect(messages).toHaveLength(4);
    expect(repaired).toBe(false);
  });

  it('injects synthetic tool_result for orphaned tool_use at end of history', () => {
    const msgs = [
      makeMessage({ role: 'user', content: 'run something' }),
      makeAssistantWithTools(['tool_1']),
      // No tool result — process died here
    ];
    const { messages, repaired } = repairHistory(msgs);
    expect(repaired).toBe(true);
    expect(messages).toHaveLength(3);

    const injected = messages[2]!;
    expect(injected.role).toBe('tool');
    expect(injected.toolResults).toHaveLength(1);
    expect(injected.toolResults![0]!.toolCallId).toBe('tool_1');
    expect(injected.toolResults![0]!.isError).toBe(true);
    expect(injected.toolResults![0]!.content).toContain('interrupted');
  });

  it('injects synthetic tool_result when next message is user (not tool)', () => {
    const msgs = [
      makeMessage({ role: 'user', content: 'run something' }),
      makeAssistantWithTools(['tool_1']),
      // Process died, restarted, user sent another message
      makeMessage({ role: 'user', content: 'hello again' }),
    ];
    const { messages, repaired } = repairHistory(msgs);
    expect(repaired).toBe(true);
    expect(messages).toHaveLength(4); // original 3 + 1 injected
    expect(messages[2]!.role).toBe('tool');
    expect(messages[2]!.toolResults![0]!.toolCallId).toBe('tool_1');
    expect(messages[3]!.role).toBe('user');
    expect(messages[3]!.content).toBe('hello again');
  });

  it('handles multiple orphaned tool calls in one assistant message', () => {
    const msgs = [
      makeMessage({ role: 'user', content: 'do stuff' }),
      makeAssistantWithTools(['tool_1', 'tool_2', 'tool_3']),
    ];
    const { messages, repaired } = repairHistory(msgs);
    expect(repaired).toBe(true);
    expect(messages).toHaveLength(3);

    const injected = messages[2]!;
    expect(injected.toolResults).toHaveLength(3);
    const ids = new Set(injected.toolResults!.map((r) => r.toolCallId));
    expect(ids).toEqual(new Set(['tool_1', 'tool_2', 'tool_3']));
    for (const r of injected.toolResults!) {
      expect(r.isError).toBe(true);
    }
  });

  it('patches partial tool results (some completed, some orphaned)', () => {
    // Assistant requested 3 tools, only 2 completed before crash
    const toolResults = [
      { toolCallId: 'tool_1', content: '{"result":"ok"}', isError: false },
      { toolCallId: 'tool_2', content: '{"result":"ok"}', isError: false },
    ];
    const msgs = [
      makeMessage({ role: 'user', content: 'do stuff' }),
      makeAssistantWithTools(['tool_1', 'tool_2', 'tool_3']),
      makeMessage({
        role: 'tool',
        content: JSON.stringify(toolResults.map((r) => ({ toolCallId: r.toolCallId, content: r.content }))),
        toolResults,
      }),
    ];
    const { messages, repaired } = repairHistory(msgs);
    expect(repaired).toBe(true);
    expect(messages).toHaveLength(3); // No new message — patched existing

    const patched = messages[2]!;
    expect(patched.toolResults).toHaveLength(3);
    const errorResults = patched.toolResults!.filter((r) => r.isError);
    expect(errorResults).toHaveLength(1);
    expect(errorResults[0]!.toolCallId).toBe('tool_3');
  });

  it('handles multiple tool_use/result cycles with orphan at the end', () => {
    const msgs = [
      makeMessage({ role: 'user', content: 'step 1' }),
      makeAssistantWithTools(['tool_1']),
      makeToolResult(['tool_1']),
      makeMessage({ role: 'assistant', content: 'step 1 done, now step 2' }),
      makeMessage({ role: 'user', content: 'ok' }),
      makeAssistantWithTools(['tool_2']),
      // Crash here
    ];
    const { messages, repaired } = repairHistory(msgs);
    expect(repaired).toBe(true);
    expect(messages).toHaveLength(7); // 6 original + 1 injected

    // First cycle should be untouched
    expect(messages[1]!.toolCalls![0]!.id).toBe('tool_1');
    expect(messages[2]!.toolResults![0]!.toolCallId).toBe('tool_1');
    expect(messages[2]!.toolResults![0]!.isError).toBeFalsy();

    // Second cycle should be repaired
    const injected = messages[6]!;
    expect(injected.role).toBe('tool');
    expect(injected.toolResults![0]!.toolCallId).toBe('tool_2');
    expect(injected.toolResults![0]!.isError).toBe(true);
  });

  it('does not repair assistant messages without toolCalls', () => {
    const msgs = [
      makeMessage({ role: 'user', content: 'hello' }),
      makeMessage({ role: 'assistant', content: 'hi', toolCalls: [] }),
      makeMessage({ role: 'user', content: 'bye' }),
    ];
    const { messages, repaired } = repairHistory(msgs);
    expect(messages).toHaveLength(3);
    expect(repaired).toBe(false);
  });

  it('injected messages have valid structure', () => {
    const msgs = [
      makeMessage({ role: 'user', content: 'test' }),
      makeAssistantWithTools(['tool_abc']),
    ];
    const { messages } = repairHistory(msgs);
    const injected = messages[2]!;

    // Should have all required SessionMessage fields
    expect(injected.id).toBeTruthy();
    expect(typeof injected.id).toBe('string');
    expect(injected.role).toBe('tool');
    expect(injected.timestamp).toBeGreaterThan(0);
    expect(injected.tokenEstimate).toBeGreaterThan(0);
    expect(injected.toolResults).toBeDefined();
    expect(typeof injected.content).toBe('string');
    // Content should be valid JSON
    expect(() => JSON.parse(injected.content as string)).not.toThrow();
  });
});

// ─── Pass 2: Stray tool message removal ─────────────────────────────────────

/** Helper: make a tool message with custom content/error flags */
function makeToolMsg(
  entries: Array<{ toolCallId: string; content: string; isError?: boolean }>,
): SessionMessage {
  const toolResults = entries.map((e) => ({
    toolCallId: e.toolCallId,
    content: e.content,
    isError: e.isError ?? false,
  }));
  return makeMessage({
    role: 'tool',
    content: JSON.stringify(toolResults.map((r) => ({ toolCallId: r.toolCallId, content: r.content }))),
    toolResults,
  });
}

describe('repairHistory — stray tool messages', () => {
  it('removes a stray tool message after crash recovery user messages', () => {
    // Real scenario: assistant calls tool → crash → repair injects synthetic →
    // crash recovery user messages injected → late tool result arrives on disk
    const messages: SessionMessage[] = [
      makeAssistantWithTools(['tool-A']),
      // Repair (from a prior boot) injected synthetic result here:
      makeToolMsg([{ toolCallId: 'tool-A', content: 'Error: interrupted', isError: true }]),
      // Crash recovery messages:
      makeMessage({ role: 'user', content: '⚠️ Recovered from crash.' }),
      makeMessage({ role: 'user', content: '⚠️ Recovered from crash.' }),
      // Late-arriving REAL tool result (exec timeout fired after restart):
      makeToolMsg([{ toolCallId: 'tool-A', content: 'Error: Command timed out after 30s' }]),
      // Conversation continued:
      makeAssistantWithTools(['tool-B']),
      makeToolResult(['tool-B']),
      makeMessage({ role: 'user', content: 'Ping pong' }),
    ];

    const { messages: result, repaired } = repairHistory(messages);

    expect(repaired).toBe(true);
    // Stray tool message (the late-arriving one) should be removed
    expect(result.length).toBe(messages.length - 1);
    // The sequence should be: assistant → tool(synthetic) → user → user → assistant → tool → user
    expect(result.map((m) => m.role)).toEqual([
      'assistant', 'tool', 'user', 'user', 'assistant', 'tool', 'user',
    ]);
    // The surviving tool-A result should be the synthetic one (the first)
    const toolAResult = result.find(
      (m) => m.role === 'tool' && m.toolResults?.some((r) => r.toolCallId === 'tool-A'),
    );
    expect(toolAResult?.toolResults?.[0]?.content).toContain('interrupted');
  });

  it('keeps properly paired tool messages untouched', () => {
    const messages: SessionMessage[] = [
      makeAssistantWithTools(['tool-A']),
      makeToolResult(['tool-A']),
      makeMessage({ role: 'user', content: 'thanks' }),
    ];

    const { messages: result, repaired } = repairHistory(messages);
    expect(repaired).toBe(false);
    expect(result.length).toBe(3);
  });

  it('removes multiple stray tool messages in sequence', () => {
    const messages: SessionMessage[] = [
      makeAssistantWithTools(['tool-A']),
      makeToolMsg([{ toolCallId: 'tool-A', content: 'Error: interrupted', isError: true }]),
      makeMessage({ role: 'user', content: 'crash recovery' }),
      // Two stray tool results from different timed-out calls:
      makeToolMsg([{ toolCallId: 'tool-A', content: 'late result 1' }]),
      makeToolMsg([{ toolCallId: 'tool-A', content: 'late result 2' }]),
      makeMessage({ role: 'user', content: 'hello' }),
    ];

    const { messages: result, repaired } = repairHistory(messages);
    expect(repaired).toBe(true);
    expect(result.length).toBe(4); // assistant, tool(synthetic), user(crash), user(hello)
    expect(result.map((m) => m.role)).toEqual(['assistant', 'tool', 'user', 'user']);
  });
});

// ─── Pass 3: Phantom tool_result entries inside paired tool messages ──────────

describe('repairHistory — phantom tool_result entries', () => {
  it('strips phantom tool_result from a paired tool message', () => {
    // Exact production bug: assistant calls tool-B, but the tool result message
    // contains results for both tool-A (phantom/late timeout) and tool-B (real).
    // Pass 2 keeps the message because it's preceded by an assistant.
    // Pass 3 should strip tool-A's result since the assistant only requested tool-B.
    const messages: SessionMessage[] = [
      makeMessage({ role: 'user', content: 'do something' }),
      makeAssistantWithTools(['tool-B']),
      makeToolMsg([
        { toolCallId: 'tool-A', content: 'Error: Command timed out after 15s' },
        { toolCallId: 'tool-B', content: 'Error: interrupted', isError: true },
      ]),
      makeMessage({ role: 'user', content: 'restart message' }),
    ];

    const { messages: result, repaired } = repairHistory(messages);
    expect(repaired).toBe(true);
    expect(result).toHaveLength(4);
    // Tool message should only have tool-B's result now
    const toolMsg = result[2]!;
    expect(toolMsg.role).toBe('tool');
    expect(toolMsg.toolResults).toHaveLength(1);
    expect(toolMsg.toolResults![0]!.toolCallId).toBe('tool-B');
    // Content should be updated too
    const parsed = JSON.parse(toolMsg.content as string);
    expect(parsed).toHaveLength(1);
    expect(parsed[0].toolCallId).toBe('tool-B');
  });

  it('removes entire tool message if ALL results are phantom', () => {
    // Edge case: tool message has results only for IDs the assistant didn't request
    const messages: SessionMessage[] = [
      makeMessage({ role: 'user', content: 'do something' }),
      makeAssistantWithTools(['tool-B']),
      makeToolMsg([
        { toolCallId: 'tool-X', content: 'phantom result 1' },
        { toolCallId: 'tool-Y', content: 'phantom result 2' },
      ]),
      makeMessage({ role: 'user', content: 'hello' }),
    ];

    const { messages: result, repaired } = repairHistory(messages);
    expect(repaired).toBe(true);
    // tool-B has no results → Pass 1 should inject synthetic
    // The phantom tool message should be dropped by Pass 3
    // Final: user, assistant, tool(synthetic for tool-B), user
    expect(result).toHaveLength(4);
    const toolMsg = result.find(m => m.role === 'tool');
    expect(toolMsg?.toolResults).toHaveLength(1);
    expect(toolMsg?.toolResults?.[0]?.toolCallId).toBe('tool-B');
  });

  it('leaves clean paired messages untouched', () => {
    const messages: SessionMessage[] = [
      makeMessage({ role: 'user', content: 'do something' }),
      makeAssistantWithTools(['tool-A', 'tool-B']),
      makeToolResult(['tool-A', 'tool-B']),
      makeMessage({ role: 'assistant', content: 'done' }),
    ];

    const { messages: result, repaired } = repairHistory(messages);
    expect(repaired).toBe(false);
    expect(result).toHaveLength(4);
    expect(result[2]!.toolResults).toHaveLength(2);
  });

  it('handles multi-tool assistant with one phantom and one valid result', () => {
    // Assistant called tool-A and tool-B. Tool message has tool-A, tool-B, and phantom tool-C.
    const messages: SessionMessage[] = [
      makeMessage({ role: 'user', content: 'do stuff' }),
      makeAssistantWithTools(['tool-A', 'tool-B']),
      makeToolMsg([
        { toolCallId: 'tool-A', content: 'ok' },
        { toolCallId: 'tool-C', content: 'phantom' },
        { toolCallId: 'tool-B', content: 'ok' },
      ]),
      makeMessage({ role: 'assistant', content: 'results received' }),
    ];

    const { messages: result, repaired } = repairHistory(messages);
    expect(repaired).toBe(true);
    expect(result).toHaveLength(4);
    const toolMsg = result[2]!;
    expect(toolMsg.toolResults).toHaveLength(2);
    const ids = new Set(toolMsg.toolResults!.map(r => r.toolCallId));
    expect(ids).toEqual(new Set(['tool-A', 'tool-B']));
  });
});

// ─── Exact crash scenario: assistant(toolCalls) → user (no tool result) ───────

describe('repairHistory — in-session orphan (API error recovery)', () => {
  it('repairs assistant(toolCalls) followed directly by user message', () => {
    // This is the exact scenario that kills sessions in production:
    // 1. Assistant calls a tool
    // 2. The tool execution fails/errors or API rejects
    // 3. Error handler emits error message to user
    // 4. User sends a new message
    // 5. Session now has: assistant(toolCalls=[A]) → user(new msg)
    // 6. Anthropic rejects: "tool_use ids found without tool_result blocks"
    const messages: SessionMessage[] = [
      makeMessage({ role: 'system', content: 'You are a helpful assistant.' }),
      makeMessage({ role: 'user', content: 'Check the weather' }),
      makeAssistantWithTools(['tool-weather']),
      // No tool result — error/crash happened here
      makeMessage({ role: 'user', content: 'Hey, recovery mode' }),
    ];

    const { messages: result, repaired } = repairHistory(messages);
    expect(repaired).toBe(true);
    // Should inject synthetic tool_result between assistant and user
    expect(result).toHaveLength(5);
    expect(result.map((m) => m.role)).toEqual([
      'system', 'user', 'assistant', 'tool', 'user',
    ]);
    // The injected tool result should be for the orphaned tool call
    const toolMsg = result.find((m) => m.role === 'tool');
    expect(toolMsg?.toolResults).toHaveLength(1);
    expect(toolMsg?.toolResults?.[0]?.toolCallId).toBe('tool-weather');
    expect(toolMsg?.toolResults?.[0]?.isError).toBe(true);
  });

  it('repairs multiple tool calls followed by user message', () => {
    // Assistant called 3 tools in parallel, none completed
    const messages: SessionMessage[] = [
      makeMessage({ role: 'user', content: 'Do three things' }),
      makeAssistantWithTools(['tool-1', 'tool-2', 'tool-3']),
      makeMessage({ role: 'user', content: 'Never mind' }),
    ];

    const { messages: result, repaired } = repairHistory(messages);
    expect(repaired).toBe(true);
    expect(result).toHaveLength(4); // user, assistant, tool(synthetic), user
    expect(result.map((m) => m.role)).toEqual(['user', 'assistant', 'tool', 'user']);
    const toolMsg = result[2]!;
    expect(toolMsg.toolResults).toHaveLength(3);
    const ids = new Set(toolMsg.toolResults!.map((r) => r.toolCallId));
    expect(ids).toEqual(new Set(['tool-1', 'tool-2', 'tool-3']));
  });

  it('repairs orphan at the very end of history (no following message)', () => {
    // Process died mid-tool-execution, session ends with orphaned tool_use
    const messages: SessionMessage[] = [
      makeMessage({ role: 'user', content: 'Run something' }),
      makeAssistantWithTools(['tool-exec']),
    ];

    const { messages: result, repaired } = repairHistory(messages);
    expect(repaired).toBe(true);
    expect(result).toHaveLength(3);
    expect(result[2]?.role).toBe('tool');
    expect(result[2]?.toolResults?.[0]?.toolCallId).toBe('tool-exec');
    expect(result[2]?.toolResults?.[0]?.isError).toBe(true);
  });

  it('repairs mid-conversation orphan with valid history before and after', () => {
    // Full conversation with a crash in the middle
    const messages: SessionMessage[] = [
      makeMessage({ role: 'system', content: 'system prompt' }),
      makeMessage({ role: 'user', content: 'first question' }),
      makeAssistantWithTools(['tool-A']),
      makeToolResult(['tool-A']),
      makeMessage({ role: 'assistant', content: 'Here is the answer.' }),
      makeMessage({ role: 'user', content: 'second question' }),
      makeAssistantWithTools(['tool-B']),
      // Crash here — no tool result for tool-B
      makeMessage({ role: 'user', content: 'are you there?' }),
      makeMessage({ role: 'assistant', content: 'Yes, sorry about that.' }),
    ];

    const { messages: result, repaired } = repairHistory(messages);
    expect(repaired).toBe(true);
    expect(result).toHaveLength(10); // 9 original + 1 synthetic
    expect(result.map((m) => m.role)).toEqual([
      'system', 'user', 'assistant', 'tool', 'assistant', 'user',
      'assistant', 'tool', 'user', 'assistant',
    ]);
    // First tool result should be the real one
    expect(result[3]?.toolResults?.[0]?.toolCallId).toBe('tool-A');
    expect(result[3]?.toolResults?.[0]?.isError).toBeFalsy();
    // Second tool result should be the synthetic one
    expect(result[7]?.toolResults?.[0]?.toolCallId).toBe('tool-B');
    expect(result[7]?.toolResults?.[0]?.isError).toBe(true);
  });
});
