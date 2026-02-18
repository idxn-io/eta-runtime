/**
 * src/tools/inference-loop.ts
 *
 * InferenceLoop — drives the agent's tool-use cycle.
 *
 * The loop:
 *   1. Fetch session history from SessionManager
 *   2. Build an InferenceRequest with tool schemas
 *   3. Route to ModelRouter — collect the full response
 *   4. If the response contains tool calls → execute each, append results, goto 2
 *   5. If no tool calls → return final text content
 *
 * Design notes:
 * - Model-agnostic: works with any provider that emits ToolCall[] in InferenceResult
 * - Max iterations prevents runaway loops (default 25)
 * - Emits ToolCallEvent before execution, ToolResultEvent after
 * - Session history is the canonical source of truth — the loop re-reads it each
 *   iteration so compaction, injection, etc. are automatically included
 * - SessionMessage → Message conversion is done here, not in providers (separation)
 */

import type { SessionManager } from '../sessions/index.js';
import type { SessionMessage } from '../sessions/index.js';
import type { ModelRouter } from '../providers/index.js';
import type { Message, ToolResult as ProviderToolResult } from '../providers/index.js';
import type { EventBus, ToolCall } from '../core/index.js';
import { ToolCallEvent, ToolResultEvent } from '../core/index.js';
import type { ToolRegistry } from './registry.js';
import type { ToolContext } from './types.js';

const DEFAULT_MAX_ITERATIONS = 25;
const SOURCE = 'inference-loop';

// ─── InferenceLoop ────────────────────────────────────────────────────────────

export class InferenceLoop {
  /**
   * Run the inference→tool→inference cycle until the model stops calling tools
   * or the iteration limit is reached.
   *
   * @param sessionKey     Session to operate on (must already exist in sessionManager)
   * @param model          Resolved model identifier for ModelRouter
   * @param sessionManager Source of conversation history
   * @param router         ModelRouter to dispatch inference requests
   * @param registry       ToolRegistry for dispatching tool calls
   * @param context        ToolContext (sessionKey, workspaceDir, bus)
   * @param maxIterations  Safeguard against runaway loops (default 25)
   * @returns              Final text content from the model
   */
  async run(
    sessionKey: string,
    model: string,
    sessionManager: SessionManager,
    router: ModelRouter,
    registry: ToolRegistry,
    context: ToolContext,
    maxIterations: number = DEFAULT_MAX_ITERATIONS,
  ): Promise<string> {
    const bus = context.bus;

    for (let iteration = 0; iteration < maxIterations; iteration++) {
      // ── 1. Build messages from current session history ────────────────────

      const history = sessionManager.getHistory(sessionKey);
      const messages = history.map(sessionMessageToMessage);

      // ── 2. Gather tool schemas ─────────────────────────────────────────────

      const tools = registry.getSchemas();

      // ── 3. Route to model ──────────────────────────────────────────────────

      const result = await router.route({
        messages,
        tools: tools.length > 0 ? tools : undefined,
        model,
      });

      // ── 4. Persist assistant response ──────────────────────────────────────

      sessionManager.addMessage(sessionKey, {
        role: 'assistant',
        content: result.content,
        toolCalls: result.toolCalls?.map((tc) => ({
          id: tc.id,
          name: tc.name,
          arguments: tc.arguments,
        })),
      });

      // ── 5. Check for tool calls ────────────────────────────────────────────

      if (!result.toolCalls || result.toolCalls.length === 0) {
        // No tool calls → model is done
        return result.content;
      }

      // ── 6. Execute each tool call ──────────────────────────────────────────

      const toolResults: ProviderToolResult[] = [];

      for (const toolCall of result.toolCalls) {
        // Emit observability event before execution
        bus.emitSync(
          new ToolCallEvent(sessionKey, toolCall.name, toolCall.arguments, SOURCE),
        );

        const toolResult = await registry.execute(toolCall, context);

        // Emit observability event after execution
        bus.emitSync(
          new ToolResultEvent(
            sessionKey,
            toolCall.name,
            toolResult.data,
            toolResult.status === 'error' ? toolResult.error : undefined,
            SOURCE,
          ),
        );

        // Serialize for the model: success → JSON of data, error → error message
        const serialized =
          toolResult.status === 'error'
            ? `Error: ${toolResult.error}`
            : JSON.stringify(toolResult.data);

        toolResults.push({
          toolCallId: toolCall.id,
          content: serialized,
          isError: toolResult.status === 'error',
        });
      }

      // ── 7. Persist tool results to session ─────────────────────────────────

      sessionManager.addMessage(sessionKey, {
        role: 'tool',
        // content carries a concise summary; the structured data is in toolResults
        content: JSON.stringify(
          toolResults.map((r) => ({ toolCallId: r.toolCallId, content: r.content })),
        ),
        toolResults: toolResults.map((r) => ({
          toolCallId: r.toolCallId,
          content: r.content,
          isError: r.isError,
        })),
      });

      // Continue loop — model will see the tool results in the next iteration
    }

    // Iteration limit hit — return last content or a sentinel
    console.warn(
      `[InferenceLoop] max iterations (${maxIterations}) reached for session ${sessionKey}`,
    );
    const finalHistory = sessionManager.getHistory(sessionKey);
    // Return last assistant message content as best-effort
    for (let i = finalHistory.length - 1; i >= 0; i--) {
      const msg = finalHistory[i];
      if (msg && msg.role === 'assistant' && msg.content) {
        return msg.content;
      }
    }
    return '';
  }
}

// ─── Session → Provider Message Conversion ───────────────────────────────────

/**
 * Convert a SessionMessage to the provider-layer Message type.
 *
 * The shapes are nearly identical — the main mapping concerns:
 * - SessionToolCall → ToolCall (same fields: id, name, arguments)
 * - SessionToolResult → ProviderToolResult (same fields: toolCallId, content, isError)
 *
 * This conversion lives here (not in providers) so providers stay provider-agnostic.
 */
function sessionMessageToMessage(msg: SessionMessage): Message {
  const out: Message = {
    role: msg.role,
    content: msg.content,
  };

  if (msg.toolCalls && msg.toolCalls.length > 0) {
    out.toolCalls = msg.toolCalls.map(
      (tc): ToolCall => ({
        id: tc.id,
        name: tc.name,
        arguments: tc.arguments,
      }),
    );
  }

  if (msg.toolResults && msg.toolResults.length > 0) {
    out.toolResults = msg.toolResults.map((tr) => ({
      toolCallId: tr.toolCallId,
      content: tr.content,
      isError: tr.isError,
    }));
  }

  return out;
}
