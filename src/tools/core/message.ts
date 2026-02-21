/**
 * src/tools/core/message.ts
 *
 * message tool — proactive outbound messaging through channel plugins.
 *
 * This tool lets the agent initiate messages, react to messages, reply,
 * edit, or delete messages without waiting for an inbound event.
 *
 * Architecture:
 *   The tool receives a `getChannelActions` factory at registration time.
 *   At call time it resolves the requested channel's ChannelActions interface
 *   and delegates the operation. This keeps tools/ isolated from channels/:
 *   no channel code is imported here.
 *
 * Supported actions:
 *   send   — send a new message to a target chat/user
 *   react  — react to a message with an emoji
 *   reply  — reply to a specific message
 *   delete — delete a message
 *   edit   — edit a previously sent message
 *
 * Required parameters vary by action — see parameter descriptions.
 */

import type { ToolDefinition, ToolResult } from '../types.js';
import type { ChannelActions } from '../../channels/types.js';
import { MessageSendEvent } from '../../core/event-types.js';

// ─── Factory ──────────────────────────────────────────────────────────────────

/**
 * Create the message tool with a channel actions resolver.
 *
 * @param getChannelActions  Factory that maps a channel name to its ChannelActions,
 *                           or returns null if the channel is unavailable.
 *                           Called at tool invocation time (not at registration time)
 *                           so channels that start after boot are still reachable.
 */
export function createMessageTool(
  getChannelActions: (channel: string) => ChannelActions | null,
): ToolDefinition {
  return {
    name: 'message',
    description:
      'Send, react to, reply to, edit, or delete messages via a channel plugin. ' +
      'Lets the agent initiate outbound messages without waiting for an inbound event. ' +
      'Default channel: "telegram". ' +
      'Actions: send (new message), react (emoji reaction), reply (threaded reply), ' +
      'delete (remove a message), edit (update message text), ' +
      'sendFile (send audio/document/voice file from disk path).',
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['send', 'react', 'reply', 'delete', 'edit', 'sendFile'],
          description:
            'The operation to perform. ' +
            '"send": send a new message to target. ' +
            '"react": add an emoji reaction to a message. ' +
            '"reply": reply to a specific message. ' +
            '"delete": delete a message. ' +
            '"edit": edit the text of a previously sent message. ' +
            '"sendFile": send a file (audio/voice/document) from a local disk path.',
        },
        channel: {
          type: 'string',
          description: 'Channel to use (default: "telegram")',
        },
        target: {
          type: 'string',
          description: 'Chat or user ID to send to (required for "send" action)',
        },
        message: {
          type: 'string',
          description:
            'Message content (required for "send", "reply", "edit" actions)',
        },
        messageId: {
          type: 'string',
          description:
            'ID of the message to react to, reply to, delete, or edit ' +
            '(required for "react", "reply", "delete", "edit" actions)',
        },
        chatId: {
          type: 'string',
          description:
            'Chat ID containing the message ' +
            '(required for "react", "reply", "delete", "edit" actions)',
        },
        emoji: {
          type: 'string',
          description: 'Emoji to react with (required for "react" action, e.g. "👍")',
        },
        silent: {
          type: 'boolean',
          description: 'Send without a notification sound (optional, for "send" action)',
        },
        replyTo: {
          type: 'string',
          description:
            'Message ID to quote/reply-to within a "send" action (optional)',
        },
        filePath: {
          type: 'string',
          description:
            'Absolute path to a file on disk (required for "sendFile" action)',
        },
        fileType: {
          type: 'string',
          enum: ['voice', 'audio', 'document'],
          description:
            'How to send the file: "voice" (plays inline), "audio" (with metadata), ' +
            '"document" (generic). Default: "audio". (for "sendFile" action)',
        },
        caption: {
          type: 'string',
          description: 'Caption text for the file (optional, for "sendFile" action)',
        },
        duration: {
          type: 'number',
          description: 'Duration in seconds for audio/voice files (optional, for "sendFile" action)',
        },
        buttons: {
          type: 'array',
          description: 'Inline keyboard rows for "send" action (optional)',
          items: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                text: { type: 'string', description: 'Button label' },
                callbackData: { type: 'string', description: 'Callback data' },
                url: { type: 'string', description: 'URL to open' },
              },
              required: ['text'],
            },
          },
        },
      },
      required: ['action'],
    },

    async handler(params, context): Promise<ToolResult> {
      const action = params['action'] as string;
      const channel = (params['channel'] as string | undefined) ?? 'telegram';

      // Resolve the channel actions
      const channelActions = getChannelActions(channel);
      if (channelActions === null) {
        return {
          status: 'error',
          error: `Channel '${channel}' is not available or does not support proactive actions`,
        };
      }

      switch (action) {
        case 'send': {
          const target = params['target'] as string | undefined;
          const message = params['message'] as string | undefined;

          if (!target) {
            return { status: 'error', error: '"send" action requires "target" (chat ID)' };
          }
          if (!message) {
            return { status: 'error', error: '"send" action requires "message" content' };
          }

          const silent = params['silent'] as boolean | undefined;
          const replyTo = params['replyTo'] as string | undefined;
          const buttons = params['buttons'] as
            | Array<Array<{ text: string; callbackData?: string; url?: string }>>
            | undefined;

          try {
            const result = await channelActions.send(target, message, {
              silent,
              replyTo,
              buttons,
            });

            // Emit MessageSendEvent so relay and other bus subscribers see this message.
            // Without this, messages sent via the tool (e.g. from cron jobs) bypass the
            // event bus and never trigger the chat relay to other mesh peers.
            const sessionKey = `${channel}:${target}`;
            context.bus.emit(
              new MessageSendEvent(channel, target, message, undefined, undefined, 'message-tool', sessionKey),
            );

            return {
              status: 'success',
              data: result,
            };
          } catch (err) {
            return { status: 'error', error: String(err) };
          }
        }

        case 'react': {
          const messageId = params['messageId'] as string | undefined;
          const chatId = params['chatId'] as string | undefined;
          const emoji = params['emoji'] as string | undefined;

          if (!messageId) return { status: 'error', error: '"react" action requires "messageId"' };
          if (!chatId) return { status: 'error', error: '"react" action requires "chatId"' };
          if (!emoji) return { status: 'error', error: '"react" action requires "emoji"' };

          if (!channelActions.react) {
            return {
              status: 'error',
              error: `Channel '${channel}' does not support reactions`,
            };
          }

          try {
            await channelActions.react(messageId, chatId, emoji);
            return { status: 'success', data: { reacted: true } };
          } catch (err) {
            return { status: 'error', error: String(err) };
          }
        }

        case 'reply': {
          const messageId = params['messageId'] as string | undefined;
          const chatId = params['chatId'] as string | undefined;
          const message = params['message'] as string | undefined;

          if (!messageId) return { status: 'error', error: '"reply" action requires "messageId"' };
          if (!chatId) return { status: 'error', error: '"reply" action requires "chatId"' };
          if (!message) return { status: 'error', error: '"reply" action requires "message" content' };

          if (!channelActions.reply) {
            return {
              status: 'error',
              error: `Channel '${channel}' does not support replies`,
            };
          }

          try {
            await channelActions.reply(messageId, chatId, message);

            // Emit so relay sees replies too
            const replySessionKey = `${channel}:${chatId}`;
            context.bus.emit(
              new MessageSendEvent(channel, chatId, message, undefined, undefined, 'message-tool', replySessionKey),
            );

            return { status: 'success', data: { replied: true } };
          } catch (err) {
            return { status: 'error', error: String(err) };
          }
        }

        case 'delete': {
          const messageId = params['messageId'] as string | undefined;
          const chatId = params['chatId'] as string | undefined;

          if (!messageId) return { status: 'error', error: '"delete" action requires "messageId"' };
          if (!chatId) return { status: 'error', error: '"delete" action requires "chatId"' };

          if (!channelActions.delete) {
            return {
              status: 'error',
              error: `Channel '${channel}' does not support message deletion`,
            };
          }

          try {
            await channelActions.delete(messageId, chatId);
            return { status: 'success', data: { deleted: true } };
          } catch (err) {
            return { status: 'error', error: String(err) };
          }
        }

        case 'edit': {
          const messageId = params['messageId'] as string | undefined;
          const chatId = params['chatId'] as string | undefined;
          const message = params['message'] as string | undefined;

          if (!messageId) return { status: 'error', error: '"edit" action requires "messageId"' };
          if (!chatId) return { status: 'error', error: '"edit" action requires "chatId"' };
          if (!message) return { status: 'error', error: '"edit" action requires "message" content' };

          if (!channelActions.edit) {
            return {
              status: 'error',
              error: `Channel '${channel}' does not support message editing`,
            };
          }

          try {
            await channelActions.edit(messageId, chatId, message);
            return { status: 'success', data: { edited: true } };
          } catch (err) {
            return { status: 'error', error: String(err) };
          }
        }

        case 'sendFile': {
          const target = params['target'] as string | undefined;
          const filePath = params['filePath'] as string | undefined;

          if (!target) {
            return { status: 'error', error: '"sendFile" action requires "target" (chat ID)' };
          }
          if (!filePath) {
            return { status: 'error', error: '"sendFile" action requires "filePath" (absolute path to file)' };
          }

          if (!channelActions.sendFile) {
            return {
              status: 'error',
              error: `Channel '${channel}' does not support file sending`,
            };
          }

          const fileType = params['fileType'] as 'voice' | 'audio' | 'document' | undefined;
          const caption = params['caption'] as string | undefined;
          const duration = params['duration'] as number | undefined;
          const silent = params['silent'] as boolean | undefined;
          const replyTo = params['replyTo'] as string | undefined;

          try {
            const result = await channelActions.sendFile(target, filePath, {
              type: fileType,
              caption,
              duration,
              silent,
              replyTo,
            });

            // Emit so relay sees file sends (caption is the meaningful text content)
            if (caption) {
              const fileSessionKey = `${channel}:${target}`;
              context.bus.emit(
                new MessageSendEvent(channel, target, caption, undefined, undefined, 'message-tool', fileSessionKey),
              );
            }

            return { status: 'success', data: result };
          } catch (err) {
            return { status: 'error', error: String(err) };
          }
        }

        default:
          return {
            status: 'error',
            error: `Unknown action '${action}'. Valid actions: send, react, reply, delete, edit, sendFile`,
          };
      }
    },
  };
}
