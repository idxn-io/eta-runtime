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
import { ContextOverflowError } from '../providers/index.js';
import type { Message, ToolResult as ProviderToolResult } from '../providers/index.js';
import type { EventBus, ToolCall } from '../core/index.js';
import { ToolCallEvent, ToolResultEvent, InferenceChunkEvent, messageToText } from '../core/index.js';
import { ToolRegistry } from './registry.js';
import { logInferenceResponse } from './request-log.js';
import type { ToolContext } from './types.js';

const DEFAULT_MAX_ITERATIONS = 50;
/** Max times an empty end-of-turn (after tool use) is nudged before accepting it. */
const MAX_EMPTY_NUDGES = 2;
const MAX_TOKEN_NUDGES = 4;
const DEFAULT_CEILING_MAX_ITERATIONS = 5;
const SOURCE = 'inference-loop';

/**
 * Thrown when the model ends its turn with no text and no tool calls and
 * nudging didn't help, or immediately on a provider refusal
 * (stop_reason=refusal). Before this existed the loop returned '', which
 * callers read as "interrupted by pending message" and dropped silently.
 */
export class EmptyResponseError extends Error {
  constructor(
    readonly stopReason: InferenceResult['stopReason'],
    readonly rawStopReason: string | undefined,
    readonly diag: InferenceResult['diag'],
    readonly nudges: number,
  ) {
    super(
      stopReason === 'refusal'
        ? `Model refused (stop_reason=refusal${diag?.requestId ? `, request ${diag.requestId}` : ''}). ` +
          `Context likely tripped a provider safety classifier — rephrase, or /reset if it keeps happening.`
        : `Model returned an empty reply ${nudges + 1}× (stop_reason=${rawStopReason ?? stopReason}` +
          `${diag?.blockTypes ? `, blocks=[${diag.blockTypes.join(',')}]` : ''}` +
          `${diag?.requestId ? `, request ${diag.requestId}` : ''}). Session may be stuck — try /reset.`,
    );
    this.name = 'EmptyResponseError';
  }
}

/**
 * Thrown when the inference loop hits its iteration limit while still mid-tool-chain.
 * Carries the last assistant content so the runtime can display it alongside a
 * "Continue?" prompt with inline buttons.
 */
export class IterationLimitError extends Error {
  constructor(
    /** Last assistant text content (may be empty if model only made tool calls) */
    readonly lastContent: string,
    /** The iteration budget that was exhausted */
    readonly iterationBudget: number,
  ) {
    super(`Iteration limit reached (${iterationBudget})`);
    this.name = 'IterationLimitError';
  }
}

/** Detect transient network/connection errors that are safe to retry. */
function isTransientConnectionError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  const msg = err.message.toLowerCase();
  const name = err.name;
  // Anthropic SDK wraps connection failures as APIConnectionError
  if (name === 'APIConnectionError') return true;
  // Common transient indicators
  if (msg.includes('etimedout') || msg.includes('econnreset') ||
      msg.includes('econnrefused') || msg.includes('enotfound') ||
      msg.includes('fetch failed') || msg.includes('socket hang up') ||
      msg.includes('network') || msg.includes('connection error')) return true;
  // Check cause chain
  const cause = (err as any).cause;
  if (cause instanceof Error) return isTransientConnectionError(cause);
  return false;
}

/**
 * Options for context ceiling behavior — forced progress summary when
 * approaching the token limit mid-tool-chain.
 */
export interface ContextCeilingOptions {
  /** Hard token ceiling. When exceeded, the summary turn triggers. */
  ceiling: number;

  /**
   * Custom prompt for the forced summary. Your rules for good remembering.
   * If not provided, a sensible default is used.
   */
  instructions?: string;

  /**
   * Tool names from the main registry that should be available during the
   * ceiling turn. Typically memory tools (memory_write, memory_read, etc.)
   * so the model can persist findings before compaction rolls them up.
   * If not provided or empty, no tools are available (pure text summary).
   */
  allowedTools?: string[];

  /**
   * Called when the ceiling fires, before the forced summary turn. Lets the
   * caller (e.g. SubAgentManager) know the returned text is a mid-task
   * progress summary, not a final answer, so it can resume after compaction.
   */
  onTriggered?: () => void;
}

const DEFAULT_CEILING_INSTRUCTIONS =
  'Context window approaching limit. You MUST stop calling tools other than memory tools. ' +
  'First, use memory_write to save any critical findings, results, or progress to the appropriate ' +
  'memory file (e.g. memory/YYYY-MM-DD.md). Then summarize your current progress: what you have ' +
  'accomplished so far, what results you found, and what remains to be done. Be thorough — this ' +
  'summary will be the only record in the session after compaction.';

const DEFAULT_CEILING_ALLOWED_TOOLS = ['memory_write', 'memory_read', 'memory_search', 'memory_list'];

// ─── InferenceLoop ────────────────────────────────────────────────────────────

export type LoopExit = 'complete' | 'cancelled' | 'interrupted' | 'aborted';

export class InferenceLoop {
  /** Why the last run() returned. '' responses are only ever cancelled/interrupted/aborted. */
  lastExit: LoopExit = 'complete';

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
   * @param contextCeiling  Optional context ceiling configuration. When the
   *                       session's real token count exceeds the ceiling mid-loop,
   *                       the model is forced to emit a progress summary. Includes
   *                       customizable prompt (rules for good remembering) and
   *                       allowed tools (typically memory tools) so findings can
   *                       be persisted before compaction.
   * @param hasPendingMessage  Optional callback that returns true when the user has
   *                       sent a new message while this tool chain is running.
   *                       When detected between iterations, the loop exits early
   *                       so the runtime can inject the user's message and let the
   *                       model decide whether to continue or pivot. Only checked
   *                       after iteration 0 (first response always completes).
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
    contextCeiling?: ContextCeilingOptions,
    hasPendingMessage?: () => boolean,
    /** AbortSignal for cancelling in-flight API streams (group chat restart) */
    abortSignal?: AbortSignal,
    /** Extended/adaptive thinking configuration */
    thinking?: { enabled: boolean; budgetTokens: number; mode?: 'extended' | 'adaptive'; effort?: 'low' | 'medium' | 'high' | 'xhigh' | 'max' },
    /** Max output tokens override */
    maxTokens?: number,
  ): Promise<string> {
    const bus = context.bus;
    let iteration = 0;
    let iterationBudget = maxIterations;
    let emptyNudges = 0;
    this.lastExit = 'complete';
    let maxTokenNudges = 0;

    while (iteration < iterationBudget) {
      // ── 0. Cancellation check (between tool-call iterations) ───────────────
      if (isCancelled?.()) {
        this.lastExit = 'cancelled';
        return '';
      }

      // ── 0b. Interrupt check — user sent a message while we're mid-chain ───
      // Skip on iteration 0 (let the first response complete) so we don't
      // interrupt before the model has done anything. After that, if a message
      // is queued, break out so the runtime can inject it.
      if (iteration > 0 && hasPendingMessage?.()) {
        console.log(
          `[${SOURCE}] pending message detected at iteration ${iteration} — ` +
          `interrupting tool chain for session ${sessionKey}`,
        );
        // Return empty string — agent-runtime will repair orphaned tool_use
        // and process the queued message as the next turn.
        this.lastExit = 'interrupted';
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
        signal: abortSignal,
        thinking,
        maxTokens,
      };

      // ── 3. Route to model (streaming for iter 0, non-streaming for rest) ──
      // Exception: when thinking is enabled, Anthropic requires streaming for ALL
      // calls (operations >10 min require streaming per SDK constraint).

      let result!: InferenceResult;
      const useStreaming = (streaming && iteration === 0) || thinking?.enabled;

      try {
        if (useStreaming) {
          result = await this.routeStreaming(sessionKey, request, router, bus);
        } else {
          result = await router.route(request);
        }
      } catch (err) {
        // ── Abort handling (group chat restart) ─────────────────────────────
        // When the AbortController fires (new message in group chat), the
        // streaming request throws. Return empty string so the runtime can
        // clean up and restart with updated context.
        if (abortSignal?.aborted) {
          console.log(`[${SOURCE}] inference aborted for ${sessionKey} — returning for restart`);
          this.lastExit = 'aborted';
          return '';
        }
        if (err instanceof Error && (err.name === 'AbortError' || err.message.includes('aborted'))) {
          console.log(`[${SOURCE}] inference aborted (AbortError) for ${sessionKey}`);
          this.lastExit = 'aborted';
          return '';
        }

        // ── Context overflow recovery ───────────────────────────────────────
        // If the prompt exceeds the model's context window, try emergency
        // compaction and retry once. If it still fails, re-throw so
        // agent-runtime can roll back the triggering message.
        if (err instanceof ContextOverflowError) {
          console.warn(
            `[${SOURCE}] context overflow in ${sessionKey} at iteration ${iteration} — ` +
            `attempting emergency compaction`,
          );

          // Force compaction regardless of threshold
          try {
            await sessionManager.compact(sessionKey, router);
            console.log(`[${SOURCE}] emergency compaction complete — retrying inference`);
          } catch (compactErr) {
            console.error(`[${SOURCE}] emergency compaction failed:`, compactErr);
            throw err; // Re-throw original overflow error
          }

          // Retry once with compacted history
          try {
            const compactedHistory = sessionManager.getHistory(sessionKey);
            const compactedMessages = compactedHistory.map(sessionMessageToMessage);
            const retryRequest = {
              messages: compactedMessages,
              tools: request.tools,
              model,
              systemPromptTiers,
              signal: abortSignal,
            };

            if (useStreaming) {
              result = await this.routeStreaming(sessionKey, retryRequest, router, bus);
            } else {
              result = await router.route(retryRequest);
            }

            console.log(`[${SOURCE}] inference succeeded after emergency compaction`);
          } catch (retryErr) {
            // Still failing — session needs manual intervention
            console.error(
              `[${SOURCE}] inference still failing after emergency compaction — ` +
              `session ${sessionKey} needs message rollback`,
            );
            // Re-throw as ContextOverflowError so agent-runtime can handle
            throw retryErr instanceof ContextOverflowError ? retryErr : err;
          }
        } else if (isTransientConnectionError(err)) {
          // ── Transient connection errors ────────────────────────────────────
          // Network hiccups, DNS failures on cold boot, API timeouts.
          // Retry up to 3 times with exponential backoff before giving up.
          const maxRetries = 3;
          let retried = false;
          for (let attempt = 1; attempt <= maxRetries; attempt++) {
            const delayMs = 1000 * Math.pow(2, attempt - 1); // 1s, 2s, 4s
            console.warn(
              `[${SOURCE}] transient connection error in ${sessionKey} — ` +
              `retry ${attempt}/${maxRetries} after ${delayMs}ms`,
            );
            await new Promise(resolve => setTimeout(resolve, delayMs));

            if (abortSignal?.aborted) {
              console.log(`[${SOURCE}] inference aborted during retry backoff for ${sessionKey}`);
              this.lastExit = 'aborted';
              return '';
            }

            try {
              if (useStreaming) {
                result = await this.routeStreaming(sessionKey, request, router, bus);
              } else {
                result = await router.route(request);
              }
              retried = true;
              console.log(`[${SOURCE}] retry ${attempt} succeeded for ${sessionKey}`);
              break;
            } catch (retryErr) {
              if (attempt === maxRetries) {
                console.error(
                  `[${SOURCE}] all ${maxRetries} retries exhausted for ${sessionKey}`,
                );
                throw err; // Throw original error
              }
              // Otherwise loop continues to next attempt
            }
          }
          if (!retried) throw err;
        } else {
          throw err;
        }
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

      // ── 3c. Request log — one line per model call (metadata only) ─────────
      logInferenceResponse({
        sessionKey,
        iteration,
        model: result.model ?? model,
        streamed: !!useStreaming,
        messages: messages.length,
        result,
      });

      // ── 3d. Refusal — don't persist, don't nudge, surface it ─────────────
      // Retrying the same context against a classifier just refuses again,
      // and persisting the empty turn teaches the model to keep emitting them.
      if (result.stopReason === 'refusal' && (!result.toolCalls || result.toolCalls.length === 0)) {
        console.warn(
          `[${SOURCE}] ${sessionKey}: REFUSAL at iteration ${iteration} ` +
          `(req=${result.diag?.requestId ?? '?'} msg=${result.diag?.messageId ?? '?'} ` +
          `text=${result.content?.length ?? 0} chars)`,
        );
        if (result.content && result.content.trim()) {
          // Partial text before the refusal — keep it so the user sees it
          sessionManager.addMessage(sessionKey, { role: 'assistant', content: result.content });
        }
        throw new EmptyResponseError('refusal', result.rawStopReason, result.diag, 0);
      }

      // ── 4. Persist assistant response ──────────────────────────────────────
      // Empty assistant turns (no text, no tool calls) are NOT persisted:
      // they carry no information and a run of them in history primes the
      // model to keep producing empties (observed 2026-10-28).
      const isEmptyTurn =
        (!result.content || result.content.trim() === '') &&
        (!result.toolCalls || result.toolCalls.length === 0);

      if (!isEmptyTurn) sessionManager.addMessage(sessionKey, {
        role: 'assistant',
        content: result.content,
        toolCalls: result.toolCalls?.map((tc) => ({
          id: tc.id,
          name: tc.name,
          arguments: tc.arguments,
        })),
      });

      // ── 4b. Strip processed images from session history ─────────────────────
      // Now that the model has responded, any images in earlier messages are
      // dead weight — the model already consumed them. Replace base64 data
      // with lightweight text stubs to prevent re-sending on every future
      // inference call. This runs on every iteration but is a fast no-op
      // when there are no images to strip.
      sessionManager.stripProcessedImages(sessionKey);

      // ── 5. Check for tool calls ────────────────────────────────────────────

      if (!result.toolCalls || result.toolCalls.length === 0) {
        // Empty end-of-turn right after tool results is not a real completion:
        // the model stalled. Nudge it to continue (bounded) instead of
        // returning '' and letting callers count it as done.
        const isEmpty = !result.content || result.content.trim() === '';
        // Output budget exhausted (usually by thinking) with nothing emitted:
        // this is a truncation, not a completion. Tell the model why so it
        // can split the work, and allow more retries than a plain stall.
        if (isEmpty && result.stopReason === 'max_tokens' && maxTokenNudges < MAX_TOKEN_NUDGES) {
          maxTokenNudges++;
          console.warn(`[inference-loop] ${sessionKey}: empty reply hit max_tokens (nudge ${maxTokenNudges}/${MAX_TOKEN_NUDGES})`);
          sessionManager.addMessage(sessionKey, {
            role: 'user',
            content:
              '[runtime] Your last reply hit the output-token limit before producing anything ' +
              '(likely spent on thinking). Think less per turn and split large outputs: write big ' +
              'files in several smaller tool calls. Continue the task from where you left off.',
          });
          continue;
        }
        if (isEmpty && emptyNudges < MAX_EMPTY_NUDGES) {
          emptyNudges++;
          console.warn(`[inference-loop] ${sessionKey}: empty end-of-turn (stop=${result.stopReason}) (nudge ${emptyNudges}/${MAX_EMPTY_NUDGES})`);
          sessionManager.addMessage(sessionKey, {
            role: 'user',
            content:
              '[runtime] Your last reply was empty. Continue the task from where you left off; ' +
              'if it is finished, write the final summary.',
          });
          continue;
        }
        if (isEmpty) {
          console.error(
            `[${SOURCE}] ${sessionKey}: empty reply persisted after ${emptyNudges} nudge(s) ` +
            `(stop=${result.rawStopReason ?? result.stopReason}) — surfacing to user`,
          );
          throw new EmptyResponseError(result.stopReason, result.rawStopReason, result.diag, emptyNudges);
        }
        // No tool calls → model is done
        return result.content;
      }

      // ── 6. Execute each tool call ──────────────────────────────────────────

      const toolResults: ProviderToolResult[] = [];

      for (let tcIdx = 0; tcIdx < result.toolCalls.length; tcIdx++) {
        const toolCall = result.toolCalls[tcIdx]!;

        // ── 6a. Mid-batch interrupt check ──────────────────────────────────
        // The model may return multiple tool calls in one response. Check for
        // pending messages between each tool execution, not just between
        // inference iterations. This lets the user interrupt mid-batch.
        if (toolResults.length > 0 && hasPendingMessage?.()) {
          console.log(
            `[${SOURCE}] pending message detected mid-tool-batch at iteration ${iteration} ` +
            `(${toolResults.length}/${result.toolCalls.length} tools done) — interrupting`,
          );
          // Persist partial tool results before interrupting
          const partialResults = toolResults.map((tr) => ({
            toolCallId: tr.toolCallId,
            content: tr.content,
            isError: tr.isError,
          }));
          sessionManager.addMessage(sessionKey, {
            role: 'tool',
            content: JSON.stringify(partialResults),
            toolResults: partialResults,
          });
          this.lastExit = 'interrupted';
          return '';
        }

        // Emit observability event before execution.
        // On the first tool call of each iteration, attach the assistant's
        // inline text content so channel plugins can show the model's reasoning.
        const assistantContent = (tcIdx === 0 && result.content) ? result.content : undefined;
        bus.emitSync(
          new ToolCallEvent(sessionKey, toolCall.name, toolCall.arguments, SOURCE, assistantContent),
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
      //
      // The model gets memory tools during this turn so it can persist critical
      // findings outside the session (where compaction can't touch them).

      if (contextCeiling !== undefined && contextCeiling.ceiling > 0) {
        const budget = sessionManager.getTokenBudget(sessionKey);
        if (budget.used >= contextCeiling.ceiling) {
          console.warn(
            `[InferenceLoop] context ceiling hit for ${sessionKey}: ` +
            `${budget.used} >= ${contextCeiling.ceiling} — forcing progress summary`,
          );

          try { contextCeiling.onTriggered?.(); } catch { /* observer must not break the loop */ }
          const instructions = contextCeiling.instructions ?? DEFAULT_CEILING_INSTRUCTIONS;
          const allowedToolNames = contextCeiling.allowedTools ?? DEFAULT_CEILING_ALLOWED_TOOLS;

          // Build restricted tool registry with only allowed tools (typically memory tools)
          const ceilingRegistry = new ToolRegistry();
          for (const toolName of allowedToolNames) {
            const tool = registry.get(toolName);
            if (tool) ceilingRegistry.register(tool);
          }
          const ceilingTools = ceilingRegistry.getSchemas();

          // Inject instruction as a user message
          sessionManager.addMessage(sessionKey, {
            role: 'user',
            content: `[SYSTEM: ${instructions}]`,
          });

          // Run a mini tool loop — model can call memory tools, then must produce text
          let ceilingIteration = 0;
          while (ceilingIteration < DEFAULT_CEILING_MAX_ITERATIONS) {
            const ceilingHistory = sessionManager.getHistory(sessionKey);
            const ceilingMessages = ceilingHistory.map(sessionMessageToMessage);

            const ceilingResult = await router.route({
              messages: ceilingMessages,
              tools: ceilingTools.length > 0 ? ceilingTools : undefined,
              model,
              systemPromptTiers,
            });

            // Persist assistant response
            sessionManager.addMessage(sessionKey, {
              role: 'assistant',
              content: ceilingResult.content,
              toolCalls: ceilingResult.toolCalls?.map((tc) => ({
                id: tc.id,
                name: tc.name,
                arguments: tc.arguments,
              })),
            });

            // No tool calls → summary is done
            if (!ceilingResult.toolCalls || ceilingResult.toolCalls.length === 0) {
              return ceilingResult.content;
            }

            // Execute the allowed tool calls (memory writes, etc.)
            const ceilingToolResults: ProviderToolResult[] = [];
            for (let ci = 0; ci < ceilingResult.toolCalls.length; ci++) {
              const tc = ceilingResult.toolCalls[ci]!;
              const ceilingContent = (ci === 0 && ceilingResult.content) ? ceilingResult.content : undefined;
              bus.emitSync(new ToolCallEvent(sessionKey, tc.name, tc.arguments, SOURCE, ceilingContent));
              const tr = await ceilingRegistry.execute(tc, context);
              bus.emitSync(
                new ToolResultEvent(
                  sessionKey, tc.name, tr.data,
                  tr.status === 'error' ? tr.error : undefined, SOURCE,
                ),
              );
              ceilingToolResults.push({
                toolCallId: tc.id,
                content: tr.status === 'error' ? `Error: ${tr.error}` : JSON.stringify(tr.data),
                isError: tr.status === 'error',
              });
            }

            // Persist tool results
            sessionManager.addMessage(sessionKey, {
              role: 'tool',
              content: JSON.stringify(
                ceilingToolResults.map((r) => ({ toolCallId: r.toolCallId, content: r.content })),
              ),
              toolResults: ceilingToolResults.map((r) => ({
                toolCallId: r.toolCallId,
                content: r.content,
                isError: r.isError,
              })),
            });

            ceilingIteration++;
          }

          // Ceiling mini-loop exhausted — force one final text-only turn
          console.warn(
            `[InferenceLoop] ceiling mini-loop exhausted (${DEFAULT_CEILING_MAX_ITERATIONS} iterations) — ` +
            `forcing text-only summary`,
          );
          const finalHistory = sessionManager.getHistory(sessionKey);
          const finalMessages = finalHistory.map(sessionMessageToMessage);
          const finalResult = await router.route({
            messages: finalMessages,
            tools: undefined, // No tools — must produce text
            model,
            systemPromptTiers,
          });
          sessionManager.addMessage(sessionKey, {
            role: 'assistant',
            content: finalResult.content,
          });
          return finalResult.content;
        }
      }

      // Continue loop — model will see the tool results in the next iteration
      iteration++;
    }

    // Iteration limit hit — signal truncation so the runtime can offer a continue prompt.
    // Throw a typed error that agent-runtime can catch and handle with buttons.
    console.warn(
      `[InferenceLoop] max iterations (${iterationBudget}) reached for session ${sessionKey}`,
    );
    const finalHistory = sessionManager.getHistory(sessionKey);
    let lastContent = '';
    for (let i = finalHistory.length - 1; i >= 0; i--) {
      const msg = finalHistory[i];
      if (msg && msg.role === 'assistant' && msg.content) {
        lastContent = messageToText(msg.content);
        break;
      }
    }
    throw new IterationLimitError(lastContent, iterationBudget);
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
    let finalStop: InferenceResult['stopReason'] | undefined;
    let finalRawStop: string | undefined;
    let finalDiag: InferenceResult['diag'];

    for await (const chunk of router.routeStream(request)) {
      if (chunk.done) {
        if (chunk.usage) {
          finalUsage = chunk.usage;
        }
        finalStop = chunk.stopReason;
        finalRawStop = chunk.rawStopReason;
        finalDiag = chunk.diag;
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
      stopReason:
        completedToolCalls.length > 0 ? 'tool_use' : finalStop && finalStop !== 'tool_use' ? finalStop : 'end',
      rawStopReason: finalRawStop,
      diag: finalDiag,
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
