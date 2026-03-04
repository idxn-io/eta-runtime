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
          enum: ['voice', 'audio', 'document', 'photo'],
          description:
            'How to send the file: "voice" (plays inline), "audio" (with metadata), ' +
            '"document" (generic), "photo" (inline image). Default: "audio". (for "sendFile" action)',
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

          // Guard: prevent sending to the same session the tool was invoked from.
          // The caller's sessionKey is "main:telegram:CHATID" or "agent:telegram:CHATID";
          // the target session is "telegram:TARGET" (or with main: prefix).
          // Compare the channel:target suffix to catch same-session sends.
          {
            const targetSessionSuffix = `${channel}:${target}`;
            const callerKey = context.sessionKey ?? '';
            const callerSuffix = callerKey.replace(/^[^:]+:/, ''); // strip domain prefix (main:, agent:, etc.)
            if (callerSuffix === targetSessionSuffix) {
              return {
                status: 'error',
                error:
                  'Cannot send to the same session this tool was invoked from. ' +
                  'Your prose response already arrives in this chat — just respond directly. ' +
                  'The message tool is for cross-session communication (sending to a different chat/user).',
              };
            }
          }

          const silent = params['silent'] as boolean | undefined;
          const replyTo = params['replyTo'] as string | undefined;
          const buttons = params['buttons'] as
            | Array<Array<{ text: string; callbackData?: string; url?: string }>>
            | undefined;

          try {
            // Emit MessageSendEvent — let the channel plugin handle the actual send.
            // DO NOT call channelActions.send() directly; that causes double-sends
            // because handleSend also fires on the same event.
            const sessionKey = `${channel}:${target}`;
            const evt = new MessageSendEvent(channel, target, message, undefined, undefined, 'message-tool', sessionKey);
            // Attach send options so the channel plugin can use them
            (evt as any).silent = silent;
            (evt as any).replyTo = replyTo;
            (evt as any).buttons = buttons;
            // Attach the caller's session key so the runtime can determine
            // whether this send came from the target session itself (in which
            // case the tool call is already in history) or from an external
            // session (cron, sub-agent) that needs cross-session injection.
            (evt as any).callerSessionKey = context.sessionKey;
            context.bus.emit(evt);

            return {
              status: 'success',
              data: { sent: true, target, channel },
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
            // Reply still uses channelActions directly (handleSend doesn't support
            // reply-to semantics natively). Emit event for relay only.
            await channelActions.reply(messageId, chatId, message);

            // Emit for relay/mesh — mark as already-sent so handleSend skips it
            const replySessionKey = `${channel}:${chatId}`;
            const replyEvt = new MessageSendEvent(channel, chatId, message, undefined, undefined, 'message-tool', replySessionKey);
            (replyEvt as any).alreadySent = true;
            context.bus.emit(replyEvt);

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

          const fileType = params['fileType'] as 'voice' | 'audio' | 'document' | 'photo' | undefined;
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
            // Mark as already-sent since channelActions.sendFile handled delivery
            if (caption) {
              const fileSessionKey = `${channel}:${target}`;
              const fileEvt = new MessageSendEvent(channel, target, caption, undefined, undefined, 'message-tool', fileSessionKey);
              (fileEvt as any).alreadySent = true;
              context.bus.emit(fileEvt);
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
