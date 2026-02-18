/**
 * src/tools/__tests__/message.test.ts
 *
 * Tests for the message tool (M12).
 *
 * Coverage matrix:
 *  ✓ send action calls channelActions.send with correct params
 *  ✓ send action passes silent, replyTo, and buttons options
 *  ✓ react action calls channelActions.react with correct params
 *  ✓ reply action calls channelActions.reply with correct params
 *  ✓ delete action calls channelActions.delete with correct params
 *  ✓ edit action calls channelActions.edit with correct params
 *  ✓ Returns error for unknown channel
 *  ✓ Returns error when channel actions are null
 *  ✓ Returns error for missing "target" on send
 *  ✓ Returns error for missing "message" on send
 *  ✓ Returns error for missing "messageId" on react
 *  ✓ Returns error for missing "chatId" on react
 *  ✓ Returns error for missing "emoji" on react
 *  ✓ Returns error when channel doesn't support reactions
 *  ✓ Returns error when channel doesn't support replies
 *  ✓ Returns error when channel doesn't support deletion
 *  ✓ Returns error when channel doesn't support editing
 *  ✓ Handles channelActions errors gracefully (returns error, does not throw)
 *  ✓ Returns error for unknown action
 *  ✓ Defaults channel to "telegram" when not specified
 *
 * No real Telegram API calls — ChannelActions is fully mocked.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { EventBus } from '../../core/event-bus.js';
import { createMessageTool } from '../core/message.js';
import type { ChannelActions } from '../../channels/types.js';
import type { ToolContext } from '../types.js';

// ─── Mock ChannelActions ──────────────────────────────────────────────────────

/**
 * Creates a mock ChannelActions where every method is a vi.fn().
 * We use `as unknown as ChannelActions` so TypeScript doesn't fight us on
 * the Mock↔typed-function mismatch — this is standard practice for test doubles.
 */
function makeMockActions(overrides?: Partial<ChannelActions>): ChannelActions & {
  send: ReturnType<typeof vi.fn>;
  react: ReturnType<typeof vi.fn>;
  reply: ReturnType<typeof vi.fn>;
  delete: ReturnType<typeof vi.fn>;
  edit: ReturnType<typeof vi.fn>;
} {
  const base = {
    send: vi.fn().mockResolvedValue({ messageId: '42', chatId: '123456', timestamp: 1_700_000_000_000 }),
    react: vi.fn().mockResolvedValue(undefined),
    reply: vi.fn().mockResolvedValue(undefined),
    delete: vi.fn().mockResolvedValue(undefined),
    edit: vi.fn().mockResolvedValue(undefined),
  };
  return { ...base, ...overrides } as typeof base & ChannelActions;
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

function makeContext(): ToolContext {
  return {
    sessionKey: 'test-session',
    workspaceDir: '/tmp/test-workspace',
    bus: new EventBus(),
  };
}

// ─── Tests ────────────────────────────────────────────────────────────────────

describe('message tool', () => {
  let mockActions: ReturnType<typeof makeMockActions>;
  let getChannelActions: (channel: string) => ChannelActions | null;
  let ctx: ToolContext;

  beforeEach(() => {
    mockActions = makeMockActions();
    getChannelActions = (channel: string) => {
      if (channel === 'telegram') return mockActions;
      return null;
    };
    ctx = makeContext();
  });

  // ─── Tool shape ──────────────────────────────────────────────────────────

  it('has the correct name', () => {
    const tool = createMessageTool(getChannelActions);
    expect(tool.name).toBe('message');
  });

  it('declares "action" as a required parameter', () => {
    const tool = createMessageTool(getChannelActions);
    const params = tool.parameters as {
      required: string[];
      properties: Record<string, unknown>;
    };
    expect(params.required).toContain('action');
    expect(params.properties['action']).toBeDefined();
  });

  // ─── send ────────────────────────────────────────────────────────────────

  describe('send action', () => {
    it('calls channelActions.send with target and message', async () => {
      const tool = createMessageTool(getChannelActions);
      const result = await tool.handler(
        { action: 'send', target: '123456', message: 'Hello!' },
        ctx,
      );

      expect(result.status).toBe('success');
      expect(mockActions.send).toHaveBeenCalledOnce();
      expect(mockActions.send).toHaveBeenCalledWith('123456', 'Hello!', expect.any(Object));
    });

    it('returns the SendResult from the channel', async () => {
      const tool = createMessageTool(getChannelActions);
      const result = await tool.handler(
        { action: 'send', target: '123456', message: 'Hi' },
        ctx,
      );

      expect(result.status).toBe('success');
      expect(result.data).toMatchObject({
        messageId: '42',
        chatId: '123456',
      });
    });

    it('passes silent option', async () => {
      const tool = createMessageTool(getChannelActions);
      await tool.handler(
        { action: 'send', target: '123456', message: 'quiet', silent: true },
        ctx,
      );

      expect(mockActions.send).toHaveBeenCalledWith(
        '123456',
        'quiet',
        expect.objectContaining({ silent: true }),
      );
    });

    it('passes replyTo option', async () => {
      const tool = createMessageTool(getChannelActions);
      await tool.handler(
        { action: 'send', target: '123456', message: 'reply', replyTo: '99' },
        ctx,
      );

      expect(mockActions.send).toHaveBeenCalledWith(
        '123456',
        'reply',
        expect.objectContaining({ replyTo: '99' }),
      );
    });

    it('passes buttons option', async () => {
      const buttons = [[{ text: 'Yes', callbackData: 'yes' }]];
      const tool = createMessageTool(getChannelActions);
      await tool.handler(
        { action: 'send', target: '123456', message: 'choose', buttons },
        ctx,
      );

      expect(mockActions.send).toHaveBeenCalledWith(
        '123456',
        'choose',
        expect.objectContaining({ buttons }),
      );
    });

    it('returns error when target is missing', async () => {
      const tool = createMessageTool(getChannelActions);
      const result = await tool.handler({ action: 'send', message: 'Hi' }, ctx);
      expect(result.status).toBe('error');
      expect(result.error).toMatch(/target/i);
    });

    it('returns error when message is missing', async () => {
      const tool = createMessageTool(getChannelActions);
      const result = await tool.handler({ action: 'send', target: '123456' }, ctx);
      expect(result.status).toBe('error');
      expect(result.error).toMatch(/message/i);
    });

    it('handles channelActions.send throwing gracefully', async () => {
      mockActions.send.mockRejectedValue(new Error('Network error'));
      const tool = createMessageTool(getChannelActions);
      const result = await tool.handler(
        { action: 'send', target: '123456', message: 'Hi' },
        ctx,
      );
      expect(result.status).toBe('error');
      expect(result.error).toMatch(/Network error/);
    });
  });

  // ─── react ───────────────────────────────────────────────────────────────

  describe('react action', () => {
    it('calls channelActions.react with correct params', async () => {
      const tool = createMessageTool(getChannelActions);
      const result = await tool.handler(
        { action: 'react', messageId: '77', chatId: '123456', emoji: '👍' },
        ctx,
      );

      expect(result.status).toBe('success');
      expect(mockActions.react).toHaveBeenCalledWith('77', '123456', '👍');
    });

    it('returns error when messageId is missing', async () => {
      const tool = createMessageTool(getChannelActions);
      const result = await tool.handler({ action: 'react', chatId: '123456', emoji: '👍' }, ctx);
      expect(result.status).toBe('error');
      expect(result.error).toMatch(/messageId/i);
    });

    it('returns error when chatId is missing', async () => {
      const tool = createMessageTool(getChannelActions);
      const result = await tool.handler({ action: 'react', messageId: '77', emoji: '👍' }, ctx);
      expect(result.status).toBe('error');
      expect(result.error).toMatch(/chatId/i);
    });

    it('returns error when emoji is missing', async () => {
      const tool = createMessageTool(getChannelActions);
      const result = await tool.handler(
        { action: 'react', messageId: '77', chatId: '123456' },
        ctx,
      );
      expect(result.status).toBe('error');
      expect(result.error).toMatch(/emoji/i);
    });

    it('returns error when channel does not support reactions', async () => {
      const noReactions = makeMockActions({ react: undefined });
      const tool = createMessageTool((_ch) => noReactions);
      const result = await tool.handler(
        { action: 'react', messageId: '77', chatId: '123456', emoji: '👍' },
        ctx,
      );
      expect(result.status).toBe('error');
      expect(result.error).toMatch(/reactions/i);
    });
  });

  // ─── reply ───────────────────────────────────────────────────────────────

  describe('reply action', () => {
    it('calls channelActions.reply with correct params', async () => {
      const tool = createMessageTool(getChannelActions);
      const result = await tool.handler(
        { action: 'reply', messageId: '88', chatId: '123456', message: 'Here you go!' },
        ctx,
      );

      expect(result.status).toBe('success');
      expect(mockActions.reply).toHaveBeenCalledWith('88', '123456', 'Here you go!');
    });

    it('returns error when message is missing', async () => {
      const tool = createMessageTool(getChannelActions);
      const result = await tool.handler(
        { action: 'reply', messageId: '88', chatId: '123456' },
        ctx,
      );
      expect(result.status).toBe('error');
      expect(result.error).toMatch(/message/i);
    });

    it('returns error when channel does not support replies', async () => {
      const noReply = makeMockActions({ reply: undefined });
      const tool = createMessageTool((_ch) => noReply);
      const result = await tool.handler(
        { action: 'reply', messageId: '88', chatId: '123456', message: 'Hi' },
        ctx,
      );
      expect(result.status).toBe('error');
      expect(result.error).toMatch(/replies/i);
    });
  });

  // ─── delete ──────────────────────────────────────────────────────────────

  describe('delete action', () => {
    it('calls channelActions.delete with correct params', async () => {
      const tool = createMessageTool(getChannelActions);
      const result = await tool.handler(
        { action: 'delete', messageId: '55', chatId: '123456' },
        ctx,
      );

      expect(result.status).toBe('success');
      expect(mockActions.delete).toHaveBeenCalledWith('55', '123456');
    });

    it('returns error when messageId is missing', async () => {
      const tool = createMessageTool(getChannelActions);
      const result = await tool.handler({ action: 'delete', chatId: '123456' }, ctx);
      expect(result.status).toBe('error');
      expect(result.error).toMatch(/messageId/i);
    });

    it('returns error when channel does not support deletion', async () => {
      const noDelete = makeMockActions({ delete: undefined });
      const tool = createMessageTool((_ch) => noDelete);
      const result = await tool.handler(
        { action: 'delete', messageId: '55', chatId: '123456' },
        ctx,
      );
      expect(result.status).toBe('error');
      expect(result.error).toMatch(/deletion/i);
    });
  });

  // ─── edit ────────────────────────────────────────────────────────────────

  describe('edit action', () => {
    it('calls channelActions.edit with correct params', async () => {
      const tool = createMessageTool(getChannelActions);
      const result = await tool.handler(
        { action: 'edit', messageId: '66', chatId: '123456', message: 'Updated text' },
        ctx,
      );

      expect(result.status).toBe('success');
      expect(mockActions.edit).toHaveBeenCalledWith('66', '123456', 'Updated text');
    });

    it('returns error when message is missing', async () => {
      const tool = createMessageTool(getChannelActions);
      const result = await tool.handler(
        { action: 'edit', messageId: '66', chatId: '123456' },
        ctx,
      );
      expect(result.status).toBe('error');
      expect(result.error).toMatch(/message/i);
    });

    it('returns error when channel does not support editing', async () => {
      const noEdit = makeMockActions({ edit: undefined });
      const tool = createMessageTool((_ch) => noEdit);
      const result = await tool.handler(
        { action: 'edit', messageId: '66', chatId: '123456', message: 'Updated' },
        ctx,
      );
      expect(result.status).toBe('error');
      expect(result.error).toMatch(/editing/i);
    });
  });

  // ─── Channel resolution ───────────────────────────────────────────────────

  describe('channel resolution', () => {
    it('defaults to "telegram" when channel is not specified', async () => {
      const lookup = vi.fn((_ch: string): ChannelActions | null => mockActions);
      const tool = createMessageTool(lookup);
      await tool.handler({ action: 'send', target: '123456', message: 'Hi' }, ctx);
      expect(lookup).toHaveBeenCalledWith('telegram');
    });

    it('uses the specified channel', async () => {
      const lookup = vi.fn((_ch: string): ChannelActions | null => mockActions);
      const tool = createMessageTool(lookup);
      await tool.handler(
        { action: 'send', channel: 'browser', target: 'user1', message: 'Hi' },
        ctx,
      );
      expect(lookup).toHaveBeenCalledWith('browser');
    });

    it('returns error for unknown channel', async () => {
      const tool = createMessageTool(getChannelActions);
      const result = await tool.handler(
        { action: 'send', channel: 'unknown', target: '123456', message: 'Hi' },
        ctx,
      );
      expect(result.status).toBe('error');
      expect(result.error).toMatch(/unknown/i);
    });

    it('returns error when getChannelActions returns null', async () => {
      const tool = createMessageTool(() => null);
      const result = await tool.handler(
        { action: 'send', target: '123456', message: 'Hi' },
        ctx,
      );
      expect(result.status).toBe('error');
      expect(result.error).toMatch(/not available/i);
    });
  });

  // ─── Unknown action ───────────────────────────────────────────────────────

  it('returns error for unknown action', async () => {
    const tool = createMessageTool(getChannelActions);
    const result = await tool.handler({ action: 'teleport' }, ctx);
    expect(result.status).toBe('error');
    expect(result.error).toMatch(/unknown action/i);
  });
});
