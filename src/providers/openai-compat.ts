/**
 * src/providers/openai-compat.ts
 *
 * OpenAI-compatible provider adapter. Wraps the `openai` SDK behind the
 * unified LLMProvider interface.
 *
 * Works with any OpenAI-API-compatible endpoint:
 * - xAI (Grok)
 * - OpenRouter
 * - NVIDIA NIM
 * - Ollama (local)
 * - Standard OpenAI
 *
 * OpenAI-specific normalizations:
 * - System prompts become the first message with role 'system'
 * - Tool results become individual messages with role 'tool' + tool_call_id
 * - Tool calls in assistant messages use the tool_calls array format
 *
 * Error handling:
 * - Rate limits (429) → exponential backoff, up to MAX_RETRIES attempts
 * - Auth errors (401) → throw immediately
 * - Network errors → retry once
 */

import OpenAI from 'openai';
import type {
  LLMProvider,
  InferenceRequest,
  InferenceResult,
  InferenceChunk,
  Message,
} from './types.js';
import type { ToolCall, ContentPart } from '../core/index.js';
import { messageToText } from '../core/index.js';

const MAX_RETRIES = 3;
const BASE_DELAY_MS = 1000;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function mapFinishReason(reason: string | null | undefined): InferenceResult['stopReason'] {
  switch (reason) {
    case 'stop':
      return 'end';
    case 'tool_calls':
    case 'function_call':
      return 'tool_use';
    case 'length':
      return 'max_tokens';
    case 'content_filter':
      return 'refusal';
    case null:
    case undefined:
      return 'end';
    default:
      return 'other';
  }
}

/**
 * Build OpenAI user content from a ContentPart[] or plain string.
 * Returns a plain string for text-only content (backwards compatible),
 * or an array of OpenAI content parts for multi-modal content.
 */
function buildOpenAIUserContent(
  content: string | ContentPart[],
): string | OpenAI.Chat.ChatCompletionContentPart[] {
  if (typeof content === 'string') return content;

  const parts: OpenAI.Chat.ChatCompletionContentPart[] = content.map((part) => {
    if (part.type === 'text') {
      return {
        type: 'text',
        text: part.text ?? '',
      } satisfies OpenAI.Chat.ChatCompletionContentPartText;
    }
    // Image part — OpenAI image_url with data URI
    const mimeType = part.mimeType ?? 'image/jpeg';
    const dataUri = `data:${mimeType};base64,${part.imageBase64 ?? ''}`;
    return {
      type: 'image_url',
      image_url: { url: dataUri },
    } satisfies OpenAI.Chat.ChatCompletionContentPartImage;
  });

  // If only one text part, return as plain string for cleaner API payloads
  if (parts.length === 1 && parts[0].type === 'text') {
    return (parts[0] as OpenAI.Chat.ChatCompletionContentPartText).text;
  }

  return parts;
}

/**
 * Convert our Message[] to OpenAI's ChatCompletionMessageParam[].
 *
 * Key differences from Anthropic:
 * - System prompt is injected as the first message (role: 'system')
 * - Tool results become individual messages per result, not a combined block
 * - If both systemPromptOverride and a system-role message exist, override wins
 */
function toOpenAIMessages(
  messages: Message[],
  systemPromptOverride?: string,
): OpenAI.Chat.ChatCompletionMessageParam[] {
  const result: OpenAI.Chat.ChatCompletionMessageParam[] = [];

  // Inject system prompt at the top — OpenAI expects it as first message
  if (systemPromptOverride) {
    result.push({ role: 'system', content: systemPromptOverride });
  }

  for (const msg of messages) {
    switch (msg.role) {
      case 'system':
        // If no override was set, inject the inline system message
        // System messages are always plain text — use messageToText()
        if (!systemPromptOverride) {
          result.push({ role: 'system', content: messageToText(msg.content) });
        }
        // If override was set, skip inline system messages
        break;

      case 'user': {
        const userContent = buildOpenAIUserContent(msg.content);
        result.push({ role: 'user', content: userContent });
        break;
      }

      case 'assistant': {
        const toolCalls: OpenAI.Chat.ChatCompletionMessageToolCall[] | undefined =
          msg.toolCalls?.map((tc) => ({
            id: tc.id,
            type: 'function' as const,
            function: {
              name: tc.name,
              // OpenAI expects arguments as a JSON string
              arguments: JSON.stringify(tc.arguments),
            },
          }));

        // Assistant content is always text (models can't output images)
        const assistantText = messageToText(msg.content);
        result.push({
          role: 'assistant',
          content: assistantText || null,
          tool_calls: toolCalls,
        });
        break;
      }

      case 'tool': {
        // Each tool result becomes its own message — OpenAI protocol requires one per tool_call_id
        if (msg.toolResults) {
          for (const tr of msg.toolResults) {
            result.push({
              role: 'tool',
              content: tr.content,
              tool_call_id: tr.toolCallId,
            });
          }
        }
        break;
      }
    }
  }

  return result;
}

/** Extract ToolCall[] from an OpenAI response's tool_calls array */
function extractToolCalls(
  toolCalls: OpenAI.Chat.ChatCompletionMessageToolCall[] | null | undefined,
): ToolCall[] | undefined {
  if (!toolCalls || toolCalls.length === 0) return undefined;

  // ChatCompletionMessageToolCall is a union of ChatCompletionMessageFunctionToolCall
  // and ChatCompletionMessageCustomToolCall — only function calls have a .function property.
  const functionCalls = toolCalls.filter(
    (tc): tc is OpenAI.Chat.ChatCompletionMessageFunctionToolCall =>
      'function' in tc && typeof (tc as OpenAI.Chat.ChatCompletionMessageFunctionToolCall).function !== 'undefined',
  );

  if (functionCalls.length === 0) return undefined;

  return functionCalls.map((tc) => {
    let args: Record<string, unknown> = {};
    try {
      args = JSON.parse(tc.function.arguments) as Record<string, unknown>;
    } catch {
      // Keep empty args on parse failure
    }
    return { id: tc.id, name: tc.function.name, arguments: args };
  });
}

export interface OpenAICompatConfig {
  apiKey: string;
  baseUrl?: string;
  /** Default model to use when none is specified in the request */
  defaultModel?: string;
  /** Human-readable provider id, defaults to 'openai-compat' */
  providerId?: string;
}

export class OpenAICompatProvider implements LLMProvider {
  readonly id: string;
  private client: OpenAI;
  private defaultModel: string;

  constructor(config: OpenAICompatConfig) {
    this.id = config.providerId ?? 'openai-compat';
    this.defaultModel = config.defaultModel ?? 'gpt-4o';
    // maxRetries=0 so we own the retry logic
    this.client = new OpenAI({
      apiKey: config.apiKey,
      baseURL: config.baseUrl,
      maxRetries: 0,
    });
  }

  async sendMessage(request: InferenceRequest): Promise<InferenceResult> {
    const messages = toOpenAIMessages(request.messages, request.systemPrompt);
    const model = request.model || this.defaultModel;

    const tools: OpenAI.Chat.ChatCompletionTool[] | undefined = request.tools?.map((td) => ({
      type: 'function' as const,
      function: {
        name: td.name,
        description: td.description,
        parameters: td.parameters,
      },
    }));

    let lastError: Error | undefined;
    for (let attempt = 0; attempt < MAX_RETRIES; attempt++) {
      try {
        const response = await this.client.chat.completions.create(
          {
            model,
            messages,
            tools: tools && tools.length > 0 ? tools : undefined,
            max_tokens: request.maxTokens,
            temperature: request.temperature,
          },
          request.signal ? { signal: request.signal } : undefined,
        );

        const choice = response.choices[0];
        return {
          content: choice?.message.content ?? '',
          toolCalls: extractToolCalls(choice?.message.tool_calls),
          usage: {
            inputTokens: response.usage?.prompt_tokens ?? 0,
            outputTokens: response.usage?.completion_tokens ?? 0,
          },
          model: response.model,
          stopReason: mapFinishReason(choice?.finish_reason),
          rawStopReason: choice?.finish_reason ?? undefined,
        };
      } catch (err) {
        lastError = err instanceof Error ? err : new Error(String(err));

        // Auth errors — non-retriable
        if (err instanceof OpenAI.AuthenticationError) {
          throw lastError;
        }

        // Rate limit — exponential backoff
        if (err instanceof OpenAI.RateLimitError) {
          if (attempt < MAX_RETRIES - 1) {
            await sleep(BASE_DELAY_MS * Math.pow(2, attempt));
            continue;
          }
          throw lastError;
        }

        // Connection errors — retry once
        if (err instanceof OpenAI.APIConnectionError) {
          if (attempt === 0) {
            await sleep(BASE_DELAY_MS);
            continue;
          }
          throw lastError;
        }

        // Other errors — don't retry
        throw lastError;
      }
    }

    throw lastError ?? new Error('OpenAICompatProvider: unknown error after retries');
  }

  async *streamMessage(request: InferenceRequest): AsyncIterable<InferenceChunk> {
    const messages = toOpenAIMessages(request.messages, request.systemPrompt);
    const model = request.model || this.defaultModel;

    const tools: OpenAI.Chat.ChatCompletionTool[] | undefined = request.tools?.map((td) => ({
      type: 'function' as const,
      function: {
        name: td.name,
        description: td.description,
        parameters: td.parameters,
      },
    }));

    const stream = await this.client.chat.completions.create(
      {
        model,
        messages,
        tools: tools && tools.length > 0 ? tools : undefined,
        max_tokens: request.maxTokens,
        temperature: request.temperature,
        stream: true,
      },
      request.signal ? { signal: request.signal } : undefined,
    );

    // Accumulate tool call deltas (OpenAI streams tool calls incrementally too)
    const accumulatedToolCalls: Record<number, { id: string; name: string; args: string }> = {};

    for await (const chunk of stream) {
      const choice = chunk.choices[0];
      if (!choice) continue;

      const delta = choice.delta;

      // Text deltas
      if (delta.content) {
        yield { delta: delta.content, done: false };
      }

      // Tool call deltas — accumulate by index
      if (delta.tool_calls) {
        for (const tcDelta of delta.tool_calls) {
          const idx = tcDelta.index;
          if (!accumulatedToolCalls[idx]) {
            accumulatedToolCalls[idx] = { id: tcDelta.id ?? '', name: tcDelta.function?.name ?? '', args: '' };
          }
          if (tcDelta.id) accumulatedToolCalls[idx].id = tcDelta.id;
          if (tcDelta.function?.name) accumulatedToolCalls[idx].name = tcDelta.function.name;
          if (tcDelta.function?.arguments) accumulatedToolCalls[idx].args += tcDelta.function.arguments;

          yield {
            delta: '',
            toolCall: {
              id: accumulatedToolCalls[idx].id,
              name: accumulatedToolCalls[idx].name,
            },
            done: false,
          };
        }
      }
    }

    // Emit any complete tool calls at the end
    for (const accumulated of Object.values(accumulatedToolCalls)) {
      let args: Record<string, unknown> = {};
      try {
        args = JSON.parse(accumulated.args) as Record<string, unknown>;
      } catch {
        // leave empty
      }
      yield {
        delta: '',
        toolCall: { id: accumulated.id, name: accumulated.name, arguments: args },
        done: false,
      };
    }

    yield { delta: '', done: true };
  }

  async isAvailable(): Promise<boolean> {
    try {
      await this.client.models.list();
      return true;
    } catch {
      return false;
    }
  }
}
