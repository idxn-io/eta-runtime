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
 *
 * Streaming strategy (when streaming=true):
 * - Iteration 0: routeStream() — emit InferenceChunkEvent per delta, accumulate
 *   full content + complete tool calls from the stream
 * - Subsequent iterations (when tool calls found): route() — non-streaming, so
 *   the complete tool-result context is always available in one shot
 * - This gives progressive display for the final user-visible answer while
 *   keeping tool-call resubmissions simple and reliable
 */

import type { SessionManager } from '../sessions/index.js';
import type { SessionMessage } from '../sessions/index.js';
import type { ModelRouter, InferenceResult, InferenceChunk } from '../providers/index.js';
import type { Message, ToolResult as ProviderToolResult } from '../providers/index.js';
import type { EventBus, ToolCall } from '../core/index.js';
import { ToolCallEvent, ToolResultEvent, InferenceChunkEvent, messageToText } from '../core/index.js';
import type { ToolRegistry } from './registry.js';
import type { ToolContext } from './types.js';

const DEFAULT_MAX_ITERATIONS = 50;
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
   * @param streaming      When true, uses routeStream() for iteration 0 and emits
   *                       InferenceChunkEvent for each text delta. Subsequent
   *                       iterations (after tool calls) always use route() to
   *                       keep tool-result handling simple.
   * @param isCancelled    Optional cancellation callback. Checked at the start of
   *                       each iteration. When it returns true the loop exits early
   *                       and returns an empty string. Used by SubAgentManager to
   *                       honour kill() requests between tool calls.
   * @param onProgress     Optional progress callback. Called when meaningful progress
   *                       is detected (e.g., subagent reporting to parent session).
   *                       When called, resets the iteration budget to allow continued
   *                       execution as long as progress is being made.
   * @param contextCeiling  Optional hard token ceiling. When the session's real
   *                       token count (from provider responses) exceeds this value
   *                       mid-loop, the model is forced to emit a progress summary
   *                       instead of continuing tool calls. This creates a clean
   *                       compaction boundary — the summary captures what was
   *                       accomplished and what remains, and everything before it
   *                       can be safely compacted on the next turn.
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
    streaming: boolean = false,
    isCancelled?: () => boolean,
    systemPromptTiers?: import('../providers/types.js').SystemPromptTier[],
    onProgress?: (toolName: string, args: any) => boolean,
    contextCeiling?: number,
  ): Promise<string> {
    const bus = context.bus;
    let iteration = 0;
    let iterationBudget = maxIterations;

    while (iteration < iterationBudget) {
      // ── 0. Cancellation check (between tool-call iterations) ───────────────
      if (isCancelled?.()) {
        return '';
      }

      // ── 1. Build messages from current session history ────────────────────

      const history = sessionManager.getHistory(sessionKey);
      const messages = history.map(sessionMessageToMessage);

      // ── 2. Gather tool schemas ─────────────────────────────────────────────

      const tools = registry.getSchemas();

      const request = {
        messages,
        tools: tools.length > 0 ? tools : undefined,
        model,
        systemPromptTiers,
      };

      // ── 3. Route to model (streaming for iter 0, non-streaming for rest) ──

      let result: InferenceResult;

      if (streaming && iteration === 0) {
        result = await this.routeStreaming(sessionKey, request, router, bus);
      } else {
        result = await router.route(request);
      }

      // ── 3b. Feed real token usage back to session manager ─────────────────
      // Provider returns actual input token count. With prompt caching,
      // inputTokens only counts uncached tokens. The real total prompt size is:
      //   inputTokens + cacheReadTokens + cacheCreationTokens
      // This calibrates shouldCompact() against reality instead of chars/4.
      {
        const realInputTotal =
          result.usage.inputTokens +
          (result.usage.cacheReadTokens ?? 0) +
          (result.usage.cacheCreationTokens ?? 0);
        if (realInputTotal > 0) {
          sessionManager.updateTokenUsage(sessionKey, realInputTotal);
        }
      }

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

        // Check for progress and reset iteration budget if detected
        if (onProgress && onProgress(toolCall.name, toolCall.arguments)) {
          console.log(
            `[InferenceLoop] progress detected via ${toolCall.name} - resetting iteration budget`
          );
          iteration = 0; // Reset iteration counter
          iterationBudget = maxIterations; // Reset budget
        }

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

      // ── 8. Context ceiling check — force summary if approaching limit ─────
      // After tool results are persisted, the session is in a consistent state.
      // If the real token count exceeds the hard ceiling, we force the model to
      // emit a progress summary instead of continuing. This creates a clean
      // compaction boundary: the summary captures progress + remaining work,
      // and everything before it can be safely rolled up on the next turn.

      if (contextCeiling !== undefined && contextCeiling > 0) {
        const budget = sessionManager.getTokenBudget(sessionKey);
        if (budget.used >= contextCeiling) {
          console.warn(
            `[InferenceLoop] context ceiling hit for ${sessionKey}: ` +
            `${budget.used} >= ${contextCeiling} — forcing progress summary`,
          );

          // Inject instruction as a user message (models respond to user, not system mid-convo)
          sessionManager.addMessage(sessionKey, {
            role: 'user',
            content:
              '[SYSTEM: Context window approaching limit. You MUST stop calling tools immediately. ' +
              'Summarize your current progress: what you have accomplished so far, what results ' +
              'you found, and what remains to be done. Be thorough — this summary will be the ' +
              'only record after compaction. Do NOT call any tools in your response.]',
          });

          // Run one final inference with NO tools — model cannot escape into more tool calls
          const summaryHistory = sessionManager.getHistory(sessionKey);
          const summaryMessages = summaryHistory.map(sessionMessageToMessage);

          const summaryResult = await router.route({
            messages: summaryMessages,
            tools: undefined, // No tools available — forces pure text response
            model,
            systemPromptTiers,
          });

          // Persist the summary as an assistant message
          sessionManager.addMessage(sessionKey, {
            role: 'assistant',
            content: summaryResult.content,
          });

          return summaryResult.content;
        }
      }

      // Continue loop — model will see the tool results in the next iteration
      iteration++;
    }

    // Iteration limit hit — return last content or a sentinel
    console.warn(
      `[InferenceLoop] max iterations (${iterationBudget}) reached for session ${sessionKey}`,
    );
    const finalHistory = sessionManager.getHistory(sessionKey);
    // Return last assistant message content as best-effort
    for (let i = finalHistory.length - 1; i >= 0; i--) {
      const msg = finalHistory[i];
      if (msg && msg.role === 'assistant' && msg.content) {
        return messageToText(msg.content);
      }
    }
    return '';
  }

  // ─── Streaming Inference ──────────────────────────────────────────────────

  /**
   * Run one streaming inference call.
   *
   * Iterates routeStream(), accumulating text content and complete tool calls.
   * Emits InferenceChunkEvent on the bus for each text delta so channel plugins
   * (Telegram edit-debounce, Browser WebSocket) can display progressive output.
   *
   * A chunk carries a "complete" tool call when:
   *   chunk.toolCall !== undefined && chunk.toolCall.arguments !== undefined
   * Both Anthropic and OpenAI-compat providers emit partial argument chunks while
   * streaming but deliver the fully-parsed arguments object in the closing chunk.
   *
   * @returns Synthetic InferenceResult from accumulated stream data.
   *          usage.inputTokens is 0 (unavailable from stream); outputTokens estimated.
   */
  private async routeStreaming(
    sessionKey: string,
    request: Parameters<ModelRouter['route']>[0],
    router: ModelRouter,
    bus: EventBus,
  ): Promise<InferenceResult> {
    let accumulatedText = '';
    const completedToolCalls: ToolCall[] = [];
    let finalUsage: InferenceResult['usage'] | undefined;

    for await (const chunk of router.routeStream(request)) {
      if (chunk.done) {
        if (chunk.usage) {
          finalUsage = chunk.usage;
        }
        break;
      }

      // Text delta — accumulate and broadcast
      if (chunk.delta) {
        accumulatedText += chunk.delta;
        bus.emitSync(new InferenceChunkEvent(sessionKey, chunk.delta, SOURCE));
      }

      // Complete tool call: both id and arguments present (arguments=undefined means partial)
      if (
        chunk.toolCall !== undefined &&
        chunk.toolCall.id !== undefined &&
        chunk.toolCall.name !== undefined &&
        chunk.toolCall.arguments !== undefined
      ) {
        completedToolCalls.push({
          id: chunk.toolCall.id,
          name: chunk.toolCall.name,
          arguments: chunk.toolCall.arguments,
        });
      }
    }

    return {
      content: accumulatedText,
      toolCalls: completedToolCalls.length > 0 ? completedToolCalls : undefined,
      usage: finalUsage ?? {
        inputTokens: 0,
        outputTokens: Math.ceil(accumulatedText.length / 4),
      },
      model: request.model,
      stopReason: completedToolCalls.length > 0 ? 'tool_use' : 'end',
    };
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
