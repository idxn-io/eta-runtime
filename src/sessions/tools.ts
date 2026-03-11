/**
 * src/sessions/tools.ts
 *
 * Session history tools for the Eta agent.
 *
 * Tools registered:
 *   session_search — search the canonical (uncompacted) conversation log
 *
 * The canonical log preserves every message ever exchanged in a session,
 * surviving compaction intact. This allows the agent to search for past
 * conversations that would otherwise be lost to context window management.
 */

import type { ToolDefinition, ToolResult } from '../tools/types.js';
import type { SessionStore } from './session-store.js';
import { messageToText } from '../core/index.js';

// ─── Tool factory ─────────────────────────────────────────────────────────────

/**
 * Create session history tools that require access to the SessionStore.
 */
export function createSessionTools(store: SessionStore): ToolDefinition[] {
  return [
    makeSessionSearchTool(store),
  ];
}

// ─── session_search ───────────────────────────────────────────────────────────

function makeSessionSearchTool(store: SessionStore): ToolDefinition {
  return {
    name: 'session_search',
    description:
      'Search the canonical (uncompacted) conversation history for a session. ' +
      'Finds messages matching a text query in the raw, immutable log that ' +
      'survives compaction. Use this to recover past conversations, find ' +
      'architectural insights, or locate discussions that were compacted away. ' +
      'By default searches the current session. Provide a sessionKey to search ' +
      'other sessions (e.g. "main:telegram:123456789" for DMs).',
    parameters: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          description: 'Text to search for (case-insensitive substring match)',
        },
        sessionKey: {
          type: 'string',
          description:
            'Session key to search. Defaults to the current session. ' +
            'Examples: "main:telegram:123456789" (DM), ' +
            '"main:telegram:-1001234567890" (group chat)',
        },
        limit: {
          type: 'number',
          description: 'Maximum number of matching messages to return (default 20)',
        },
        context: {
          type: 'number',
          description:
            'Number of surrounding messages to include for each match (default 0). ' +
            'Set to 2-3 to see the conversation around each hit.',
        },
      },
      required: ['query'],
    },

    handler: async (params, toolContext): Promise<ToolResult> => {
      const query = params.query as string;
      const sessionKey = (params.sessionKey as string) ?? toolContext.sessionKey;
      const limit = (params.limit as number) ?? 20;
      const contextWindow = (params.context as number) ?? 0;

      if (!query || query.trim().length === 0) {
        return { status: 'error', error: 'Query must not be empty' };
      }

      try {
        if (contextWindow > 0) {
          // Load full canonical log and search with context
          const allMessages = store.loadCanonical(sessionKey);
          if (allMessages.length === 0) {
            return {
              status: 'success',
              data: {
                matches: [],
                total: 0,
                note: 'No canonical log found for this session (may predate canonical logging)',
              },
            };
          }

          const queryLower = query.toLowerCase();
          const matchIndices: number[] = [];

          for (let i = 0; i < allMessages.length && matchIndices.length < limit; i++) {
            const text = messageToText(allMessages[i].content);
            if (text.toLowerCase().includes(queryLower)) {
              matchIndices.push(i);
            }
          }

          // Build results with surrounding context
          const results = matchIndices.map(idx => {
            const start = Math.max(0, idx - contextWindow);
            const end = Math.min(allMessages.length - 1, idx + contextWindow);
            const contextMessages = [];

            for (let j = start; j <= end; j++) {
              const msg = allMessages[j];
              contextMessages.push({
                role: msg.role,
                content: messageToText(msg.content).slice(0, 500),
                timestamp: msg.timestamp ? new Date(msg.timestamp).toISOString() : undefined,
                isMatch: j === idx,
              });
            }

            return {
              matchIndex: idx,
              context: contextMessages,
            };
          });

          return {
            status: 'success',
            data: {
              matches: results,
              total: matchIndices.length,
              sessionKey,
              totalMessages: allMessages.length,
            },
          };
        } else {
          // Simple search without context (faster — streams the file)
          const matches = store.searchCanonical(sessionKey, query, limit);

          const results = matches.map(msg => ({
            role: msg.role,
            content: messageToText(msg.content).slice(0, 500),
            timestamp: msg.timestamp ? new Date(msg.timestamp).toISOString() : undefined,
          }));

          return {
            status: 'success',
            data: {
              matches: results,
              total: results.length,
              sessionKey,
            },
          };
        }
      } catch (err) {
        return {
          status: 'error',
          error: `Search failed: ${err instanceof Error ? err.message : String(err)}`,
        };
      }
    },
  };
}
