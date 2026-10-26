/**
 * src/providers/__tests__/content-parts.test.ts
 *
 * Tests that provider adapters correctly build image content blocks
 * from ContentPart[] messages.
 *
 * Coverage:
 *  ✓ Anthropic: builds image content blocks from ContentPart[]
 *  ✓ Anthropic: handles plain string content unchanged
 *  ✓ Anthropic: mixed text+image parts produce correct Anthropic block array
 *  ✓ OpenAI-compat: builds image_url blocks from ContentPart[]
 *  ✓ OpenAI-compat: handles plain string content unchanged
 *  ✓ OpenAI-compat: mixed text+image parts produce data URI format
 *
 * The internal message-building functions are tested by intercepting
 * the API call and inspecting the messages argument passed to the SDK.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { AnthropicProvider } from '../anthropic.js';
import { OpenAICompatProvider } from '../openai-compat.js';
import type { Message } from '../types.js';
import type { ContentPart } from '../../core/index.js';

// ─── Mock SDK helpers ─────────────────────────────────────────────────────────

// We intercept client.messages.stream / client.chat.completions.create to
// capture the messages array that was built by the provider's internal converter.

function makeAnthropicResponse(text: string) {
  return {
    id: 'msg_test',
    type: 'message',
    role: 'assistant',
    content: [{ type: 'text', text }],
    model: 'claude-3-5-haiku',
    stop_reason: 'end_turn',
    stop_sequence: null,
    usage: { input_tokens: 10, output_tokens: 5 },
  };
}

function makeOpenAIResponse(text: string) {
  return {
    id: 'chatcmpl_test',
    object: 'chat.completion',
    created: 1234567890,
    model: 'gpt-4o',
    choices: [
      {
        index: 0,
        message: { role: 'assistant', content: text },
        finish_reason: 'stop',
      },
    ],
    usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
  };
}

// ─── Anthropic adapter tests ──────────────────────────────────────────────────

describe('AnthropicProvider — ContentPart[] support', () => {
  let provider: AnthropicProvider;
  let capturedMessages: unknown[];

  beforeEach(() => {
    capturedMessages = [];
    provider = new AnthropicProvider('test-key');

    // Intercept the Anthropic SDK call to capture the messages argument.
    // sendMessage uses messages.stream(...).finalMessage() (streaming transport).
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    vi.spyOn((provider as any).client.messages, 'stream').mockImplementation(
      (...args: unknown[]) => {
        const params = args[0] as Record<string, unknown>;
        capturedMessages = params['messages'] as unknown[];
        return { finalMessage: async () => makeAnthropicResponse('ok') };
      },
    );
  });

  it('passes plain string content unchanged', async () => {
    const messages: Message[] = [{ role: 'user', content: 'hello' }];
    await provider.sendMessage({ model: 'claude-3-5-haiku', messages });

    expect(capturedMessages).toHaveLength(1);
    const msg = capturedMessages[0] as Record<string, unknown>;
    expect(msg['role']).toBe('user');
    expect(msg['content']).toBe('hello');
  });

  it('builds image content blocks from ContentPart[]', async () => {
    const parts: ContentPart[] = [
      { type: 'text', text: 'What is in this image?' },
      { type: 'image', imageBase64: 'abc123', mimeType: 'image/jpeg' },
    ];
    const messages: Message[] = [{ role: 'user', content: parts }];
    await provider.sendMessage({ model: 'claude-3-5-haiku', messages });

    expect(capturedMessages).toHaveLength(1);
    const msg = capturedMessages[0] as Record<string, unknown>;
    expect(msg['role']).toBe('user');

    const content = msg['content'] as unknown[];
    expect(Array.isArray(content)).toBe(true);
    expect(content).toHaveLength(2);

    const textBlock = content[0] as Record<string, unknown>;
    expect(textBlock['type']).toBe('text');
    expect(textBlock['text']).toBe('What is in this image?');

    const imageBlock = content[1] as Record<string, unknown>;
    expect(imageBlock['type']).toBe('image');
    const source = imageBlock['source'] as Record<string, unknown>;
    expect(source['type']).toBe('base64');
    expect(source['media_type']).toBe('image/jpeg');
    expect(source['data']).toBe('abc123');
  });

  it('uses image/jpeg as default MIME type when mimeType is undefined', async () => {
    const parts: ContentPart[] = [
      { type: 'image', imageBase64: 'xyz' }, // no mimeType
    ];
    const messages: Message[] = [{ role: 'user', content: parts }];
    await provider.sendMessage({ model: 'claude-3-5-haiku', messages });

    const msg = capturedMessages[0] as Record<string, unknown>;
    const content = msg['content'] as unknown[];
    const imageBlock = content[0] as Record<string, unknown>;
    const source = imageBlock['source'] as Record<string, unknown>;
    expect(source['media_type']).toBe('image/jpeg');
  });

  it('extracts text from system ContentPart[] using messageToText', async () => {
    const parts: ContentPart[] = [
      { type: 'text', text: 'You are a helpful assistant.' },
    ];
    // Use the provider via sendMessage with a system message that has ContentPart[]
    // The system content should be extracted as plain text
    const messages: Message[] = [
      { role: 'system', content: parts },
      { role: 'user', content: 'hello' },
    ];
    await provider.sendMessage({ model: 'claude-3-5-haiku', messages });
    // If system message was handled correctly, the call should have succeeded
    // (system is extracted as string, not passed in messages array)
    expect(capturedMessages).toHaveLength(1); // only the user message
  });
});

// ─── OpenAI-compat adapter tests ──────────────────────────────────────────────

describe('OpenAICompatProvider — ContentPart[] support', () => {
  let provider: OpenAICompatProvider;
  let capturedMessages: unknown[];

  beforeEach(() => {
    capturedMessages = [];
    provider = new OpenAICompatProvider({ apiKey: 'test-key' });

    // Intercept the OpenAI SDK call
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    vi.spyOn((provider as any).client.chat.completions, 'create').mockImplementation(
      async (...args: unknown[]) => {
        const params = args[0] as Record<string, unknown>;
        capturedMessages = params['messages'] as unknown[];
        return makeOpenAIResponse('ok');
      },
    );
  });

  it('passes plain string content unchanged', async () => {
    const messages: Message[] = [{ role: 'user', content: 'hello' }];
    await provider.sendMessage({ model: 'gpt-4o', messages });

    const userMsg = (capturedMessages as Array<Record<string, unknown>>).find(
      (m) => m['role'] === 'user',
    );
    expect(userMsg?.['content']).toBe('hello');
  });

  it('builds image_url blocks from ContentPart[]', async () => {
    const parts: ContentPart[] = [
      { type: 'text', text: 'What is this?' },
      { type: 'image', imageBase64: 'abc123', mimeType: 'image/png' },
    ];
    const messages: Message[] = [{ role: 'user', content: parts }];
    await provider.sendMessage({ model: 'gpt-4o', messages });

    const userMsg = (capturedMessages as Array<Record<string, unknown>>).find(
      (m) => m['role'] === 'user',
    );

    const content = userMsg?.['content'] as unknown[];
    expect(Array.isArray(content)).toBe(true);
    expect(content).toHaveLength(2);

    const textPart = content[0] as Record<string, unknown>;
    expect(textPart['type']).toBe('text');
    expect(textPart['text']).toBe('What is this?');

    const imagePart = content[1] as Record<string, unknown>;
    expect(imagePart['type']).toBe('image_url');
    const imageUrl = imagePart['image_url'] as Record<string, unknown>;
    expect(imageUrl['url']).toBe('data:image/png;base64,abc123');
  });

  it('uses image/jpeg as default MIME type in data URI when mimeType is undefined', async () => {
    const parts: ContentPart[] = [
      { type: 'image', imageBase64: 'xyz' }, // no mimeType
    ];
    const messages: Message[] = [{ role: 'user', content: parts }];
    await provider.sendMessage({ model: 'gpt-4o', messages });

    const userMsg = (capturedMessages as Array<Record<string, unknown>>).find(
      (m) => m['role'] === 'user',
    );
    const content = userMsg?.['content'] as unknown[];
    const imagePart = content[0] as Record<string, unknown>;
    const imageUrl = imagePart['image_url'] as Record<string, unknown>;
    expect((imageUrl['url'] as string).startsWith('data:image/jpeg;base64,')).toBe(true);
  });

  it('extracts text from system ContentPart[] as plain string', async () => {
    const parts: ContentPart[] = [
      { type: 'text', text: 'You are a helpful assistant.' },
    ];
    const messages: Message[] = [
      { role: 'system', content: parts },
      { role: 'user', content: 'hello' },
    ];
    await provider.sendMessage({ model: 'gpt-4o', messages });

    const systemMsg = (capturedMessages as Array<Record<string, unknown>>).find(
      (m) => m['role'] === 'system',
    );
    // System content should be plain text, not an array
    expect(typeof systemMsg?.['content']).toBe('string');
    expect(systemMsg?.['content']).toBe('You are a helpful assistant.');
  });
});
