/**
 * src/providers/model-router-system.ts
 *
 * ModelRouterSystem — connects ModelRouter to the event bus.
 *
 * Lifecycle:
 * 1. Subscribes to InferenceRequestEvent on the bus
 * 2. On each event: routes through ModelRouter
 *    - Streaming: emits InferenceChunkEvent per delta, then InferenceResponseEvent
 *    - Non-streaming: emits InferenceResponseEvent directly
 * 3. On provider failure: emits ErrorEvent (never lets the error escape the bus)
 *
 * Design:
 * - Error isolation follows the M0 pattern: catch-log-emit, never re-throw
 * - Uses sessionKey from the request event to scope response events back
 * - All emitted events carry source = 'model-router-system'
 */

import type { EventBus } from '../core/index.js';
import {
  InferenceRequestEvent,
  InferenceResponseEvent,
  InferenceChunkEvent,
  ErrorEvent,
} from '../core/index.js';
import type { ModelRouter } from './model-router.js';
import type { Message } from './types.js';
import type { ConversationMessage, ToolCall } from '../core/index.js';

const SOURCE = 'model-router-system';

/**
 * Convert event bus ConversationMessage[] to provider-layer Message[].
 *
 * ConversationMessage (event bus) is a flatter, serializable format;
 * Message (provider layer) carries structured tool call/result objects.
 * For now we map one-to-one on role and content; tool structure is
 * passed through as-is for sessions that pre-format their messages.
 */
function toProviderMessages(messages: ConversationMessage[]): Message[] {
  return messages.map((m) => ({
    role: m.role,
    // content may be string or ContentPart[] — both Message and ConversationMessage
    // now share the same MessageContent type, so this is a safe pass-through
    content: m.content,
    // toolCallId / name fields from ConversationMessage are not used at the
    // provider layer (they're bus-layer metadata) — tool structure is in
    // toolCalls/toolResults on Message, populated by the session layer (M2+)
  }));
}

/** Convert provider ToolCall[] back to the bus-layer ToolCall[] interface */
function toBusToolCalls(toolCalls: ToolCall[] | undefined): ToolCall[] | undefined {
  return toolCalls;
}

export class ModelRouterSystem {
  private router: ModelRouter;
  private bus: EventBus;

  constructor(router: ModelRouter, bus: EventBus) {
    this.router = router;
    this.bus = bus;
    this.subscribe();
  }

  private subscribe(): void {
    // Subscribe to all inference requests (no session scoping — router handles all)
    this.bus.subscribe(InferenceRequestEvent, async (event: InferenceRequestEvent) => {
      await this.handleInferenceRequest(event);
    });
  }

  private async handleInferenceRequest(event: InferenceRequestEvent): Promise<void> {
    const sessionKey = event.sessionKey ?? '';
    // Use event model or fall back to a sensible default
    const model = event.model ?? 'claude-haiku-3-5';

    try {
      const providerMessages = toProviderMessages(event.messages);

      // Resolve the model upfront so we have provider metadata for usage tracking.
      // If routeStream internally falls back to a different provider, usage will
      // still be logged under the primary — acceptable until M2+ surfaces per-
      // response provider metadata from response headers.
      const { provider, modelId } = this.router.resolveModel(model);

      // Use streaming path — emit chunks then final response
      const stream = this.router.routeStream({
        messages: providerMessages,
        model,
        tools: event.tools,
      });

      let fullContent = '';
      let toolCalls: ToolCall[] | undefined;
      let finalUsage: { inputTokens: number; outputTokens: number; cacheReadTokens?: number; cacheCreationTokens?: number } | undefined;

      for await (const chunk of stream) {
        if (chunk.done) {
          // Capture real usage from the final chunk if the provider reports it
          if (chunk.usage) {
            finalUsage = chunk.usage;
          }
          break;
        }

        if (chunk.delta) {
          fullContent += chunk.delta;
          // Emit each text delta as an InferenceChunkEvent
          await this.bus.emit(
            new InferenceChunkEvent(sessionKey, chunk.delta, SOURCE),
          );
        }

        // Accumulate complete tool calls (done=false but toolCall has arguments)
        if (chunk.toolCall?.arguments !== undefined) {
          if (!toolCalls) toolCalls = [];
          const tc = chunk.toolCall;
          if (tc.id && tc.name && tc.arguments) {
            toolCalls.push({
              id: tc.id,
              name: tc.name,
              arguments: tc.arguments,
            });
          }
        }
      }

      // Record usage — use real data from provider if available, else estimate
      const estimatedOutputTokens = Math.ceil(fullContent.length / 4);
      this.router.recordStreamUsage(provider.id, modelId, estimatedOutputTokens, finalUsage);

      // Emit the complete response
      await this.bus.emit(
        new InferenceResponseEvent(
          sessionKey,
          fullContent,
          toBusToolCalls(toolCalls),
          SOURCE,
        ),
      );
    } catch (err) {
      const error = err instanceof Error ? err : new Error(String(err));
      console.error(`[${SOURCE}] inference failed for session '${sessionKey}':`, error.message);
      await this.bus.emit(
        new ErrorEvent(SOURCE, error, 'error', SOURCE, sessionKey),
      );
    }
  }
}
