/**
 * IRC protocol parser
 * Parses raw IRC lines into structured IRCMessage objects
 * Supports IRCv3 message tags
 */

import type { IRCMessage, MessageTags, ParsedPrefix } from './types.js';

/**
 * Parse a raw IRC message line into a structured object
 *
 * IRC message format:
 * [@tags] [:prefix] <command> [params...] [:trailing]
 *
 * Examples:
 * :nick!user@host PRIVMSG #channel :Hello world
 * @time=2023-01-01T00:00:00.000Z :nick PRIVMSG #channel :Hello
 * PING :server.name
 */
export function parseMessage(line: string): IRCMessage {
  const raw = line;
  let pos = 0;

  // Parse tags (IRCv3)
  let tags: MessageTags = {};
  if (line.startsWith('@')) {
    const spaceIdx = line.indexOf(' ');
    if (spaceIdx === -1) {
      throw new Error('Invalid IRC message: tags without command');
    }
    tags = parseTags(line.slice(1, spaceIdx));
    pos = spaceIdx + 1;
  }

  // Skip any leading spaces
  while (line[pos] === ' ') pos++;

  // Parse prefix
  let prefix: string | null = null;
  if (line[pos] === ':') {
    const spaceIdx = line.indexOf(' ', pos);
    if (spaceIdx === -1) {
      throw new Error('Invalid IRC message: prefix without command');
    }
    prefix = line.slice(pos + 1, spaceIdx);
    pos = spaceIdx + 1;
  }

  // Skip any leading spaces
  while (line[pos] === ' ') pos++;

  // Parse command and params
  const rest = line.slice(pos);
  const parts = rest.split(' ');
  const command = parts[0].toUpperCase();
  const params: string[] = [];

  for (let i = 1; i < parts.length; i++) {
    if (parts[i].startsWith(':')) {
      // Trailing parameter - rest of the message
      params.push(parts.slice(i).join(' ').slice(1));
      break;
    } else if (parts[i]) {
      params.push(parts[i]);
    }
  }

  return { tags, prefix, command, params, raw };
}

/**
 * Parse IRCv3 message tags
 * Format: key1=value1;key2=value2;key3
 */
function parseTags(tagString: string): MessageTags {
  const tags: MessageTags = {};

  for (const tag of tagString.split(';')) {
    const eqIdx = tag.indexOf('=');
    if (eqIdx === -1) {
      tags[tag] = true;
    } else {
      const key = tag.slice(0, eqIdx);
      const value = unescapeTagValue(tag.slice(eqIdx + 1));
      tags[key] = value;
    }
  }

  return tags;
}

/**
 * Unescape IRC tag values
 * Per IRCv3 spec, backslash MUST be unescaped first to avoid double-unescaping.
 * \\ -> \  \: -> ;  \s -> space  \r -> CR  \n -> LF
 *
 * We use a single-pass regex to handle all escape sequences correctly,
 * processing each escape as we encounter it (backslash escapes won't be
 * double-processed because we consume them in one match).
 */
function unescapeTagValue(value: string): string {
  // Single-pass replacement to handle all escape sequences
  return value.replace(/\\(.)/g, (_, char) => {
    switch (char) {
      case '\\':
        return '\\';
      case ':':
        return ';';
      case 's':
        return ' ';
      case 'r':
        return '\r';
      case 'n':
        return '\n';
      default:
        // Unknown escape, keep as-is (per spec)
        return char;
    }
  });
}

/**
 * Escape IRC tag values
 */
export function escapeTagValue(value: string): string {
  return value
    .replace(/\\/g, '\\\\')
    .replace(/;/g, '\\:')
    .replace(/ /g, '\\s')
    .replace(/\r/g, '\\r')
    .replace(/\n/g, '\\n');
}

/**
 * Parse a prefix (nick!user@host) into components
 */
export function parsePrefix(prefix: string): ParsedPrefix {
  const bangIdx = prefix.indexOf('!');
  const atIdx = prefix.indexOf('@', bangIdx + 1);

  if (bangIdx === -1 && atIdx === -1) {
    // Server name or just nick
    return { nick: prefix, user: null, host: null };
  }

  if (bangIdx === -1) {
    // nick@host (unusual but valid)
    return {
      nick: prefix.slice(0, atIdx),
      user: null,
      host: prefix.slice(atIdx + 1),
    };
  }

  if (atIdx === -1) {
    // nick!user (unusual but valid)
    return {
      nick: prefix.slice(0, bangIdx),
      user: prefix.slice(bangIdx + 1),
      host: null,
    };
  }

  // Full nick!user@host
  return {
    nick: prefix.slice(0, bangIdx),
    user: prefix.slice(bangIdx + 1, atIdx),
    host: prefix.slice(atIdx + 1),
  };
}

/**
 * Format a message for sending
 */
export function formatMessage(
  command: string,
  params: string[] = [],
  tags?: MessageTags
): string {
  let msg = '';

  // Add tags if present
  if (tags && Object.keys(tags).length > 0) {
    const tagParts: string[] = [];
    for (const [key, value] of Object.entries(tags)) {
      if (value === true) {
        tagParts.push(key);
      } else {
        tagParts.push(`${key}=${escapeTagValue(value)}`);
      }
    }
    msg += `@${tagParts.join(';')} `;
  }

  // Add command
  msg += command;

  // Add params
  for (let i = 0; i < params.length; i++) {
    const param = params[i];
    if (i === params.length - 1 && (param.includes(' ') || param.startsWith(':'))) {
      // Trailing parameter
      msg += ` :${param}`;
    } else {
      msg += ` ${param}`;
    }
  }

  return msg;
}

/**
 * Extract channel from a message target
 * Returns the channel if the target is a channel, null otherwise
 */
export function extractChannel(target: string): string | null {
  if (target.startsWith('#') || target.startsWith('&') || target.startsWith('!')) {
    return target;
  }
  return null;
}

/**
 * Check if a string is a valid channel name
 */
export function isChannel(target: string): boolean {
  return target.startsWith('#') || target.startsWith('&') || target.startsWith('!');
}

/**
 * Check if a string is a valid nickname
 */
export function isValidNick(nick: string): boolean {
  if (!nick || nick.length === 0 || nick.length > 32) {
    return false;
  }
  // First character must be a letter or special char
  if (!/^[a-zA-Z\[\]\\`_^{|}]/.test(nick)) {
    return false;
  }
  // Rest can include digits and hyphens
  return /^[a-zA-Z\[\]\\`_^{|}][a-zA-Z0-9\[\]\\`_^{|}\-]*$/.test(nick);
}
