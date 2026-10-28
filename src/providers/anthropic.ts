/**
 * src/providers/anthropic.ts
 *
 * Anthropic provider adapter. Wraps @anthropic-ai/sdk behind the unified
 * LLMProvider interface.
 *
 * Anthropic-specific normalizations:
 * - System prompts are a separate top-level param, not a message
 * - Tool results are sent as 'user'-role messages with tool_result content blocks
 * - Tool calls appear in 'assistant' content blocks with type 'tool_use'
 *
 * Error handling:
 * - Rate limits (429) → exponential backoff, up to MAX_RETRIES attempts
 * - Auth errors (401 / permission_error) → throw immediately, no retry
 * - Network errors → retry once
 */

import Anthropic from '@anthropic-ai/sdk';
import { ContextOverflowError } from './errors.js';
import type {
  LLMProvider,
  InferenceRequest,
  InferenceResult,
  InferenceChunk,
  Message,
  SystemPromptTier,
} from './types.js';
import type { ToolCall, ContentPart } from '../core/index.js';
import { messageToText } from '../core/index.js';

const MAX_RETRIES = 3;
const BASE_DELAY_MS = 1000;

/** Sleep helper for backoff — not exported, internal only */
function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Map from Anthropic stop_reason to our canonical stopReason.
 *  Unknown reasons map to 'other' — never fold them into 'end', or a
 *  classifier refusal becomes indistinguishable from an empty end_turn. */
function mapStopReason(reason: string | null | undefined): InferenceResult['stopReason'] {
  switch (reason) {
    case 'end_turn':
    case 'stop_sequence':
      return 'end';
    case 'tool_use':
      return 'tool_use';
    case 'max_tokens':
      return 'max_tokens';
    case 'refusal':
      return 'refusal';
    case 'pause_turn':
      return 'pause_turn';
    case null:
    case undefined:
      return 'end';
    default:
      return 'other';
  }
}

/**
 * Build Anthropic user content from a ContentPart[] or plain string.
 * Returns a plain string for text-only content (backwards compatible),
 * or an array of Anthropic content blocks for multi-modal content.
 */
function buildAnthropicUserContent(
  content: string | ContentPart[],
): string | Anthropic.Messages.ContentBlockParam[] {
  if (typeof content === 'string') return content;

  const blocks: Anthropic.Messages.ContentBlockParam[] = content.map((part) => {
    if (part.type === 'text') {
      return { type: 'text', text: part.text ?? '' } satisfies Anthropic.Messages.TextBlockParam;
    }
    // Image part — Anthropic base64 image block
    return {
      type: 'image',
      source: {
        type: 'base64',
        media_type: (part.mimeType ?? 'image/jpeg') as
          | 'image/jpeg'
          | 'image/png'
          | 'image/gif'
          | 'image/webp',
        data: part.imageBase64 ?? '',
      },
    } satisfies Anthropic.Messages.ImageBlockParam;
  });

  // If only one text block, return as plain string for cleaner API payloads
  if (blocks.length === 1 && blocks[0].type === 'text') {
    return (blocks[0] as Anthropic.Messages.TextBlockParam).text;
  }

  return blocks;
}

/**
 * Convert our canonical Message[] into Anthropic's message param format.
 * Returns { messages, systemPrompt } since Anthropic separates the system role.
 *
 * We use ContentBlockParam (send-side types) for building content arrays.
 * ContentBlock (receive-side) has extra runtime fields like `citations` and `caller`
 * that are populated by the API — they are not required when constructing inputs.
 */
function toAnthropicMessages(
  messages: Message[],
  systemPromptOverride?: string,
): {
  messages: Anthropic.Messages.MessageParam[];
  system: string | undefined;
} {
  let system: string | undefined = systemPromptOverride;

  const converted: Anthropic.Messages.MessageParam[] = [];

  for (const msg of messages) {
    switch (msg.role) {
      case 'system':
        // Last system message wins — Anthropic takes a single system string
        // (Only used as fallback when tiered system prompt is not provided)
        // System messages are always plain text — use messageToText() to extract
        system = messageToText(msg.content);
        break;

      case 'user': {
        // Build content blocks from ContentPart[] or plain string
        const userContent = buildAnthropicUserContent(msg.content);
        converted.push({ role: 'user', content: userContent });
        break;
      }

      case 'assistant': {
        // Use ContentBlockParam (send-side types) — not ContentBlock (receive-side)
        const blocks: Anthropic.Messages.ContentBlockParam[] = [];
        // Assistant content is always text (models can't output images)
        const assistantText = messageToText(msg.content);
        if (assistantText) {
          blocks.push({ type: 'text', text: assistantText });
        }
        if (msg.toolCalls) {
          for (const tc of msg.toolCalls) {
            blocks.push({
              type: 'tool_use',
              id: tc.id,
              name: tc.name,
              input: tc.arguments,
            });
          }
        }
        converted.push({
          role: 'assistant',
          // Use plain string if no tool calls — Anthropic accepts both forms
          content: blocks.length === 1 && blocks[0].type === 'text' ? assistantText : blocks,
        });
        break;
      }

      case 'tool': {
        // Tool results are sent back as a user-role message with tool_result blocks
        const resultBlocks: Anthropic.Messages.ToolResultBlockParam[] = [];
        if (msg.toolResults) {
          for (const tr of msg.toolResults) {
            resultBlocks.push({
              type: 'tool_result',
              tool_use_id: tr.toolCallId,
              content: tr.content,
              is_error: tr.isError ?? false,
            });
          }
        }
        if (resultBlocks.length > 0) {
          converted.push({ role: 'user', content: resultBlocks });
        }
        break;
      }
    }
  }

  // ── Conversation-level cache breakpoints ────────────────────────────────
  // Place cache_control on the last user-role message in the conversation.
  // This tells Anthropic to cache everything from system prompt through
  // this message. Next turn only pays for new messages after the breakpoint.
  // Minimum cacheable prefix is 1024 tokens — small conversations won't benefit,
  // but the breakpoint is harmless if below threshold.
  if (converted.length >= 2) {
    // Find the last user-role message and add cache breakpoint
    for (let i = converted.length - 1; i >= 0; i--) {
      const m = converted[i]!;
      if (m.role === 'user') {
        // Content can be string or array of blocks
        if (typeof m.content === 'string') {
          // Convert to block format so we can add cache_control
          (converted[i] as any).content = [{
            type: 'text',
            text: m.content,
            cache_control: { type: 'ephemeral' },
          }];
        } else if (Array.isArray(m.content) && m.content.length > 0) {
          // Add cache_control to the last block in this message
          const lastBlock = m.content[m.content.length - 1] as any;
          lastBlock.cache_control = { type: 'ephemeral' };
        }
        break;
      }
    }
  }

  return { messages: converted, system };
}

/** Extract ToolCall[] from an Anthropic response's content blocks */
function extractToolCalls(
  content: Anthropic.Messages.ContentBlock[],
): ToolCall[] | undefined {
  // Type predicate narrows the wide ContentBlock union to ToolUseBlock specifically
  const calls = content
    .filter((b): b is Anthropic.Messages.ToolUseBlock => b.type === 'tool_use')
    .map((b) => ({
      id: b.id,
      name: b.name,
      arguments: b.input as Record<string, unknown>,
    }));
  return calls.length > 0 ? calls : undefined;
}

/** Extract text content from Anthropic response content blocks */
function extractText(content: Anthropic.Messages.ContentBlock[]): string {
  // Type predicate narrows the wide ContentBlock union to TextBlock specifically
  return content
    .filter((b): b is Anthropic.Messages.TextBlock => b.type === 'text')
    .map((b) => b.text)
    .join('');
}

/**
 * Build Anthropic system parameter from tiered prompt blocks.
 *
 * Stratified caching: static and semi-static tiers get cache_control breakpoints.
 * Anthropic caches from the top down — longest matching prefix gets the cache hit.
 * Static content (SOUL.md, IDENTITY.md, tool schemas) goes first and almost never
 * changes, so it stays cached across turns. Semi-static (MEMORY.md, USER.md)
 * changes daily. Volatile (daily logs, runtime context) changes every turn.
 *
 * Cache savings: ~90% discount on cached input tokens (10% of full price).
 * Cache write: 25% surcharge on first request only.
 *
 * With a typical 12-15k token system prompt where 8-10k is static,
 * this reduces per-turn system prompt cost by ~60-70%.
 */
function buildTieredSystemParam(
  tiers: SystemPromptTier[],
): Anthropic.Messages.TextBlockParam[] {
  return tiers
    .filter((t) => t.text.trim().length > 0)
    .map((tier) => {
      const block: Anthropic.Messages.TextBlockParam & { cache_control?: { type: string } } = {
        type: 'text' as const,
        text: tier.text,
      };
      // Static and semi-static tiers get cache breakpoints
      // Volatile tiers (per-turn) don't — they'd invalidate the cache
      if (tier.tier === 'static' || tier.tier === 'semi-static') {
        block.cache_control = { type: 'ephemeral', ttl: '5m' as const };
      }
      return block;
    });
}

export class AnthropicProvider implements LLMProvider {
  readonly id = 'anthropic';
  private client: Anthropic;

  constructor(apiKey: string) {
    // maxRetries=0 so we handle retries ourselves with proper logic
    this.client = new Anthropic({ apiKey, maxRetries: 0 });
  }

  async sendMessage(request: InferenceRequest): Promise<InferenceResult> {
    const { messages, system } = toAnthropicMessages(request.messages, request.systemPrompt);

    // Use tiered system prompt for caching when available, fall back to flat string
    const systemParam: string | Anthropic.Messages.TextBlockParam[] | undefined =
      request.systemPromptTiers && request.systemPromptTiers.length > 0
        ? buildTieredSystemParam(request.systemPromptTiers)
        : system;

    const tools: Anthropic.Messages.Tool[] | undefined = request.tools?.map((td, i, arr) => {
      const tool: any = {
        name: td.name,
        description: td.description,
        input_schema: {
          type: 'object' as const,
          ...(td.parameters as Record<string, unknown>),
        },
      };
      // Add cache breakpoint on the last tool definition
      // Tool schemas are static — cache them alongside system prompt
      if (i === arr.length - 1) {
        tool.cache_control = { type: 'ephemeral' };
      }
      return tool;
    });

    // Build thinking config based on mode (adaptive vs extended)
    const isAdaptive = request.thinking?.mode === 'adaptive' || request.thinking?.effort;
    const thinkingParam = request.thinking?.enabled
      ? isAdaptive
        ? { type: 'adaptive' as const }
        : { type: 'enabled' as const, budget_tokens: request.thinking.budgetTokens }
      : undefined;

    // For adaptive thinking, map effort to output_config
    const outputConfig = isAdaptive && request.thinking?.effort
      ? { effort: request.thinking.effort }
      : undefined;

    let lastError: Error | undefined;
    for (let attempt = 0; attempt < MAX_RETRIES; attempt++) {
      try {
        // Build request params — conditionally include thinking
        const createParams: any = {
          model: request.model,
          max_tokens: request.maxTokens ?? 16384,
          temperature: request.temperature,
          system: systemParam,
          messages,
          tools: tools && tools.length > 0 ? tools : undefined,
        };

        // Add thinking param if enabled
        if (thinkingParam) {
          createParams.thinking = thinkingParam;
          if (isAdaptive) {
            // Adaptive thinking: effort via output_config, no temperature constraint
            if (outputConfig) createParams.output_config = outputConfig;
          } else {
            // Extended thinking requires temperature=1 (Anthropic constraint)
            createParams.temperature = 1;
          }
        }

        // Use the streaming transport and accumulate to a final Message.
        // The SDK refuses non-streaming messages.create() client-side when
        // max_tokens implies a >10 minute request (max_tokens > ~21333, or
        // > 8192 on some Opus 4 ids) — "Streaming is required for operations
        // that may take longer than 10 minutes". messages.stream().finalMessage()
        // returns the identical Message shape (usage, tool_use, thinking blocks)
        // and has no such limit. Errors surface as the same APIError subclasses.
        const t0 = Date.now();
        const msgStream = this.client.messages.stream(
          createParams,
          request.signal ? { signal: request.signal } : undefined,
        );
        const response = await msgStream.finalMessage();
        let requestId: string | undefined;
        try { requestId = (msgStream as any).request_id ?? undefined; } catch { /* sdk variance */ }

        // Extract cache stats — Anthropic returns these but they're not in the TS types yet
        const rawUsage = response.usage as unknown as Record<string, number>;

        // Extract thinking content if present (type: 'thinking' blocks)
        const thinkingBlocks = response.content.filter((b: any) => b.type === 'thinking');
        const thinkingText = thinkingBlocks.map((b: any) => b.thinking ?? '').join('\n');
        const thinkingTokens = thinkingBlocks.reduce((sum: number, b: any) => sum + (b.tokens ?? 0), 0);

        return {
          content: extractText(response.content),
          toolCalls: extractToolCalls(response.content),
          usage: {
            inputTokens: response.usage.input_tokens,
            outputTokens: response.usage.output_tokens,
            cacheReadTokens: rawUsage.cache_read_input_tokens ?? 0,
            cacheCreationTokens: rawUsage.cache_creation_input_tokens ?? 0,
            thinkingTokens: thinkingTokens > 0 ? thinkingTokens : undefined,
          },
          model: response.model,
          stopReason: mapStopReason(response.stop_reason),
          rawStopReason: response.stop_reason ?? undefined,
          thinking: thinkingText || undefined,
          diag: {
            messageId: response.id,
            requestId,
            blockTypes: response.content.map((b: any) => b.type),
            thinkingChars: thinkingText.length,
            latencyMs: Date.now() - t0,
          },
        };
      } catch (err) {
        lastError = err instanceof Error ? err : new Error(String(err));

        // Context overflow — prompt exceeds model's context window.
        // Convert to ContextOverflowError so callers can handle specifically
        // (emergency compaction, message rollback, etc.). Non-retriable at this level.
        if (err instanceof Anthropic.BadRequestError) {
          const msg = lastError.message.toLowerCase();
          if (msg.includes('prompt is too long') || msg.includes('too many tokens') || msg.includes('maximum context length')) {
            throw new ContextOverflowError(lastError.message, request.model);
          }
          // Other 400 errors fall through to generic handling
        }

        // Auth / permission errors are non-retriable — fail fast
        if (err instanceof Anthropic.AuthenticationError || err instanceof Anthropic.PermissionDeniedError) {
          throw lastError;
        }

        // Rate limit — exponential backoff
        if (err instanceof Anthropic.RateLimitError) {
          if (attempt < MAX_RETRIES - 1) {
            await sleep(BASE_DELAY_MS * Math.pow(2, attempt));
            continue;
          }
          throw lastError;
        }

        // Network / transient — retry once
        if (err instanceof Anthropic.APIConnectionError) {
          if (attempt === 0) {
            await sleep(BASE_DELAY_MS);
            continue;
          }
          throw lastError;
        }

        // Any other error — don't retry
        throw lastError;
      }
    }

    // Exhausted retries
    throw lastError ?? new Error('AnthropicProvider: unknown error after retries');
  }

  async *streamMessage(request: InferenceRequest): AsyncIterable<InferenceChunk> {
    const { messages, system } = toAnthropicMessages(request.messages, request.systemPrompt);

    // Use tiered system prompt for caching when available, fall back to flat string
    const systemParam: string | Anthropic.Messages.TextBlockParam[] | undefined =
      request.systemPromptTiers && request.systemPromptTiers.length > 0
        ? buildTieredSystemParam(request.systemPromptTiers)
        : system;

    const tools: Anthropic.Messages.Tool[] | undefined = request.tools?.map((td, i, arr) => {
      const tool: any = {
        name: td.name,
        description: td.description,
        input_schema: {
          type: 'object' as const,
          ...(td.parameters as Record<string, unknown>),
        },
      };
      if (i === arr.length - 1) {
        tool.cache_control = { type: 'ephemeral' };
      }
      return tool;
    });

    // Build thinking config based on mode (adaptive vs extended)
    const isAdaptiveStream = request.thinking?.mode === 'adaptive' || request.thinking?.effort;
    const thinkingParamStream = request.thinking?.enabled
      ? isAdaptiveStream
        ? { type: 'adaptive' as const }
        : { type: 'enabled' as const, budget_tokens: request.thinking.budgetTokens }
      : undefined;

    const outputConfigStream = isAdaptiveStream && request.thinking?.effort
      ? { effort: request.thinking.effort }
      : undefined;

    // Build create params
    const createParams: Anthropic.Messages.MessageCreateParamsStreaming = {
      model: request.model,
      max_tokens: request.maxTokens ?? 16384,
      temperature: (thinkingParamStream && !isAdaptiveStream) ? 1 : request.temperature,
      system: systemParam,
      messages,
      tools: tools && tools.length > 0 ? tools : undefined,
      stream: true,
    };

    // Add thinking param if enabled
    if (thinkingParamStream) {
      createParams.thinking = thinkingParamStream;
      if (isAdaptiveStream && outputConfigStream) {
        (createParams as any).output_config = outputConfigStream;
      }
    }

    const t0 = Date.now();
    const { data: stream, request_id: streamRequestId } = await this.client.messages
      .create(createParams, request.signal ? { signal: request.signal } : undefined)
      .withResponse();
    let streamMessageId: string | undefined;
    const streamBlockTypes: string[] = [];

    // Accumulate partial tool call inputs during streaming
    let currentToolCallId: string | undefined;
    let currentToolCallName: string | undefined;
    let currentToolCallArgs = '';

    // Accumulate usage from message_start and message_delta events
    let streamInputTokens = 0;
    let streamOutputTokens = 0;
    let streamCacheReadTokens = 0;
    let streamCacheCreationTokens = 0;

    // Track if we're in a thinking block (don't emit thinking deltas to user)
    let inThinkingBlock = false;
    let thinkingContent = '';
    let streamStopReason: string | null | undefined;

    for await (const event of stream) {
      // Capture usage from message-level events
      if (event.type === 'message_start') {
        streamMessageId = (event as any).message?.id;
        const u = (event as any).message?.usage as Record<string, number> | undefined;
        if (u) {
          streamInputTokens = u.input_tokens ?? 0;
          streamOutputTokens = u.output_tokens ?? 0;
          streamCacheReadTokens = u.cache_read_input_tokens ?? 0;
          streamCacheCreationTokens = u.cache_creation_input_tokens ?? 0;
        }
      } else if (event.type === 'message_delta') {
        const u = (event as any).usage as Record<string, number> | undefined;
        if (u) {
          streamOutputTokens += u.output_tokens ?? 0;
        }
        const sr = (event as any).delta?.stop_reason as string | null | undefined;
        if (sr) streamStopReason = sr;
      }

      if (event.type === 'content_block_start') {
        streamBlockTypes.push(event.content_block.type);
        if (event.content_block.type === 'tool_use') {
          currentToolCallId = event.content_block.id;
          currentToolCallName = event.content_block.name;
          currentToolCallArgs = '';
        } else if (event.content_block.type === 'thinking') {
          inThinkingBlock = true;
        }
      } else if (event.type === 'content_block_delta') {
        if (event.delta.type === 'text_delta') {
          yield { delta: event.delta.text, done: false };
        } else if (event.delta.type === 'thinking_delta') {
          // Accumulate thinking but don't emit to user stream
          thinkingContent += (event.delta as any).thinking ?? '';
        } else if (event.delta.type === 'input_json_delta') {
          currentToolCallArgs += event.delta.partial_json;
          yield {
            delta: '',
            toolCall: {
              id: currentToolCallId,
              name: currentToolCallName,
              arguments: undefined, // not yet parseable
            },
            done: false,
          };
        }
      } else if (event.type === 'content_block_stop') {
        if (inThinkingBlock) {
          inThinkingBlock = false;
          // Optionally log thinking content for debugging
          if (thinkingContent) {
            console.log(`[anthropic] thinking block: ${thinkingContent.length} chars`);
          }
        }
        // If we were accumulating a tool call, emit the complete one
        if (currentToolCallId && currentToolCallName) {
          let args: Record<string, unknown> = {};
          try {
            args = JSON.parse(currentToolCallArgs) as Record<string, unknown>;
          } catch {
            // Malformed JSON — leave as empty args
          }
          yield {
            delta: '',
            toolCall: {
              id: currentToolCallId,
              name: currentToolCallName,
              arguments: args,
            },
            done: false,
          };
          currentToolCallId = undefined;
          currentToolCallName = undefined;
          currentToolCallArgs = '';
        }
      }
    }

    yield {
      delta: '',
      done: true,
      thinking: thinkingContent || undefined,
      stopReason: mapStopReason(streamStopReason),
      rawStopReason: streamStopReason ?? undefined,
      diag: {
        messageId: streamMessageId,
        requestId: streamRequestId ?? undefined,
        blockTypes: streamBlockTypes,
        thinkingChars: thinkingContent.length,
        latencyMs: Date.now() - t0,
      },
      usage: {
        inputTokens: streamInputTokens,
        outputTokens: streamOutputTokens,
        cacheReadTokens: streamCacheReadTokens,
        cacheCreationTokens: streamCacheCreationTokens,
      },
    };
  }

  async isAvailable(): Promise<boolean> {
    try {
      // Cheap models.list call to verify auth + network
      await this.client.models.list();
      return true;
    } catch {
      return false;
    }
  }
}
