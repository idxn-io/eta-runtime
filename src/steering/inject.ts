/**
 * src/steering/inject.ts
 *
 * Preamble injection — modifies an InferenceRequestEvent's system message
 * by appending steering preambles. Returns a new event; does not mutate.
 */

import {
  InferenceRequestEvent,
  type ConversationMessage,
} from '../core/event-types.js';

/**
 * Inject preambles into an InferenceRequestEvent by appending to the
 * system message. If no system message exists, one is prepended.
 *
 * Returns a new InferenceRequestEvent — the original is not mutated.
 */
export function injectPreambles(
  event: InferenceRequestEvent,
  preambles: string[],
): InferenceRequestEvent {
  if (preambles.length === 0) return event;

  const messages: ConversationMessage[] = [...event.messages];
  const steeringBlock =
    '\n\n---\n' + preambles.join('\n') + '\n---';

  if (messages.length > 0 && messages[0].role === 'system') {
    const systemMsg = messages[0];
    const currentContent =
      typeof systemMsg.content === 'string' ? systemMsg.content : '';
    messages[0] = {
      ...systemMsg,
      content: currentContent + steeringBlock,
    };
  } else {
    messages.unshift({
      role: 'system' as const,
      content: steeringBlock,
    });
  }

  return new InferenceRequestEvent(
    event.sessionKey ?? '',
    messages,
    event.tools,
    event.model,
    event.source,
  );
}
