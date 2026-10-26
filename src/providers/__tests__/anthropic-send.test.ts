/**
 * AnthropicProvider.sendMessage must use the streaming transport
 * (messages.stream().finalMessage()) — never non-streaming messages.create(),
 * which the SDK rejects client-side for large max_tokens.
 */
import { describe, it, expect, vi } from 'vitest';
import { AnthropicProvider } from '../anthropic.js';

describe('AnthropicProvider.sendMessage — streaming transport', () => {
  it('uses messages.stream().finalMessage() and maps the Message', async () => {
    const provider = new AnthropicProvider('sk-test-not-real');
    const finalMessage = vi.fn().mockResolvedValue({
      model: 'claude-opus-x',
      stop_reason: 'tool_use',
      content: [
        { type: 'thinking', thinking: 'hmm' },
        { type: 'text', text: 'hello' },
        { type: 'tool_use', id: 't1', name: 'echo', input: { a: 1 } },
      ],
      usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 3, cache_creation_input_tokens: 2 },
    });
    const stream = vi.fn().mockReturnValue({ finalMessage });
    const create = vi.fn();
    (provider as any).client = { messages: { stream, create } };

    const result = await provider.sendMessage({
      model: 'claude-opus-x',
      messages: [{ role: 'user', content: 'hi' }],
      maxTokens: 64000,
    });

    expect(create).not.toHaveBeenCalled();
    expect(stream).toHaveBeenCalledOnce();
    expect(stream.mock.calls[0][0].max_tokens).toBe(64000);
    expect(stream.mock.calls[0][0].stream).toBeUndefined();
    expect(result.content).toBe('hello');
    expect(result.toolCalls?.[0]).toMatchObject({ id: 't1', name: 'echo' });
    expect(result.usage.inputTokens).toBe(10);
    expect(result.usage.cacheReadTokens).toBe(3);
    expect(result.thinking).toBe('hmm');
    expect(result.stopReason).toBe('tool_use');
  });
});
