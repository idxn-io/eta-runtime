/**
 * src/core/session-key.ts
 *
 * Centralized session key parsing utility.
 *
 * Session key formats:
 *   "main:<channel>:<userId>"              — e.g. "main:telegram:123456789"
 *   "main:<channel>:<scope>:<userId>"      — e.g. "main:telegram:dm:123456789"
 *   "agent:main:<channel>:<userId>"        — legacy/alternative prefix
 *   "subagent:<runId>"                     — sub-agent sessions
 *
 * Rather than splitting on ":" with fragile index assumptions everywhere,
 * all session key parsing should go through this utility.
 */

const SOURCE = 'session-key';

export interface ParsedSessionKey {
  /** The session type prefix: "main", "agent", "subagent" */
  prefix: string;

  /** Channel identifier (e.g. "telegram", "browser"). Undefined for subagent sessions. */
  channel?: string;

  /** User or chat ID (e.g. "123456789", "-1001234567890"). Undefined for subagent sessions. */
  target?: string;

  /** Full original session key */
  raw: string;
}

/**
 * Parse a session key into its constituent parts.
 *
 * Returns channel and target for routable session keys (main, agent).
 * Returns just prefix + raw for subagent sessions.
 *
 * Never throws — returns best-effort parse with a warning log for unknown formats.
 */
export function parseSessionKey(sessionKey: string): ParsedSessionKey {
  const parts = sessionKey.split(':');

  // "subagent:<runId>"
  if (parts[0] === 'subagent') {
    return { prefix: 'subagent', raw: sessionKey };
  }

  // "agent:main:<channel>:<userId>" (4+ parts)
  if (parts[0] === 'agent' && parts[1] === 'main' && parts.length >= 4) {
    return {
      prefix: 'agent',
      channel: parts[2],
      // Everything after channel is the target (handles colons in IDs, unlikely but safe)
      target: parts.slice(3).join(':'),
      raw: sessionKey,
    };
  }

  // "main:<channel>:<userId>" (3+ parts)
  if (parts[0] === 'main' && parts.length >= 3) {
    return {
      prefix: 'main',
      channel: parts[1],
      // Everything after channel is the target
      target: parts.slice(2).join(':'),
      raw: sessionKey,
    };
  }

  // "<channel>:<target>" (2 parts — used by scheduler delivery)
  if (parts.length === 2) {
    return {
      prefix: 'direct',
      channel: parts[0],
      target: parts[1],
      raw: sessionKey,
    };
  }

  // Unknown format — best effort
  console.warn(
    `[${SOURCE}] unknown session key format: "${sessionKey}" — returning raw`,
  );
  return { prefix: 'unknown', raw: sessionKey };
}
