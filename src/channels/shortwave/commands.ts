/**
 * IRC command helpers
 * Convenience methods for common IRC commands
 */

import { formatMessage } from './parser.js';
import type { MessageTags } from './types.js';

/**
 * Create a NICK command
 */
export function nick(nickname: string): string {
  return formatMessage('NICK', [nickname]);
}

/**
 * Create a USER command
 */
export function user(username: string, realname: string): string {
  return formatMessage('USER', [username, '0', '*', realname]);
}

/**
 * Create a JOIN command
 */
export function join(channel: string, key?: string): string {
  const params = [channel];
  if (key) params.push(key);
  return formatMessage('JOIN', params);
}

/**
 * Create a PART command
 */
export function part(channel: string, reason?: string): string {
  const params = [channel];
  if (reason) params.push(reason);
  return formatMessage('PART', params);
}

/**
 * Create a PRIVMSG command
 */
export function privmsg(target: string, message: string, tags?: MessageTags): string {
  return formatMessage('PRIVMSG', [target, message], tags);
}

/**
 * Create a NOTICE command
 */
export function notice(target: string, message: string): string {
  return formatMessage('NOTICE', [target, message]);
}

/**
 * Create a QUIT command
 */
export function quit(reason?: string): string {
  return formatMessage('QUIT', reason ? [reason] : []);
}

/**
 * Create a PING command
 */
export function ping(server: string): string {
  return formatMessage('PING', [server]);
}

/**
 * Create a PONG command
 */
export function pong(server: string): string {
  return formatMessage('PONG', [server]);
}

/**
 * Create a MODE command
 */
export function mode(target: string, modes?: string, ...params: string[]): string {
  const cmdParams = [target];
  if (modes) {
    cmdParams.push(modes);
    cmdParams.push(...params);
  }
  return formatMessage('MODE', cmdParams);
}

/**
 * Create a TOPIC command
 */
export function topic(channel: string, newTopic?: string): string {
  const params = [channel];
  if (newTopic !== undefined) params.push(newTopic);
  return formatMessage('TOPIC', params);
}

/**
 * Create a KICK command
 */
export function kick(channel: string, nickname: string, reason?: string): string {
  const params = [channel, nickname];
  if (reason) params.push(reason);
  return formatMessage('KICK', params);
}

/**
 * Create a REDACT command (IRCv3 draft/message-redaction)
 * Used to delete/redact a message by its msgid
 */
export function redact(target: string, msgid: string, reason?: string): string {
  const params = [target, msgid];
  if (reason) params.push(reason);
  return formatMessage('REDACT', params);
}

/**
 * Create a NAMES command
 */
export function names(channel: string): string {
  return formatMessage('NAMES', [channel]);
}

/**
 * Create a WHO command
 */
export function who(mask: string): string {
  return formatMessage('WHO', [mask]);
}

/**
 * Create a WHOIS command
 */
export function whois(nickname: string): string {
  return formatMessage('WHOIS', [nickname]);
}

/**
 * Create a LIST command
 */
export function list(channels?: string[]): string {
  return formatMessage('LIST', channels ? [channels.join(',')] : []);
}

/**
 * Create a INVITE command
 */
export function invite(nickname: string, channel: string): string {
  return formatMessage('INVITE', [nickname, channel]);
}

/**
 * Create an AWAY command
 */
export function away(message?: string): string {
  return formatMessage('AWAY', message ? [message] : []);
}

/**
 * Create a PASS command (server password)
 */
export function pass(password: string): string {
  return formatMessage('PASS', [password]);
}

// CAP commands for capability negotiation

/**
 * Create a CAP LS command
 */
export function capLs(version: string = '302'): string {
  return formatMessage('CAP', ['LS', version]);
}

/**
 * Create a CAP REQ command
 */
export function capReq(capabilities: string[]): string {
  return formatMessage('CAP', ['REQ', capabilities.join(' ')]);
}

/**
 * Create a CAP END command
 */
export function capEnd(): string {
  return formatMessage('CAP', ['END']);
}

// SASL commands

/**
 * Create an AUTHENTICATE command
 */
export function authenticate(data: string): string {
  // SASL data must be split into 400-byte chunks
  if (data.length <= 400) {
    return formatMessage('AUTHENTICATE', [data]);
  }

  // For long messages, we'd need to send multiple AUTHENTICATE commands
  // This is handled at a higher level
  return formatMessage('AUTHENTICATE', [data]);
}

// CHATHISTORY commands (IRCv3)

/**
 * Create a CHATHISTORY LATEST command
 * Requests the most recent messages in a channel
 */
export function chathistoryLatest(target: string, limit: number = 50): string {
  return formatMessage('CHATHISTORY', ['LATEST', target, '*', String(limit)]);
}

/**
 * Create a CHATHISTORY BEFORE command
 * Requests messages before a specific message
 */
export function chathistoryBefore(
  target: string,
  msgid: string,
  limit: number = 50
): string {
  return formatMessage('CHATHISTORY', ['BEFORE', target, `msgid=${msgid}`, String(limit)]);
}

/**
 * Create a CHATHISTORY AFTER command
 * Requests messages after a specific message
 */
export function chathistoryAfter(
  target: string,
  msgid: string,
  limit: number = 50
): string {
  return formatMessage('CHATHISTORY', ['AFTER', target, `msgid=${msgid}`, String(limit)]);
}

/**
 * Create a CHATHISTORY AROUND command
 * Requests messages around a specific message
 */
export function chathistoryAround(
  target: string,
  msgid: string,
  limit: number = 50
): string {
  return formatMessage('CHATHISTORY', ['AROUND', target, `msgid=${msgid}`, String(limit)]);
}

/**
 * Create a CHATHISTORY BETWEEN command
 * Requests messages between two timestamps
 */
export function chathistoryBetween(
  target: string,
  start: Date,
  end: Date,
  limit: number = 50
): string {
  const startTs = `timestamp=${start.toISOString()}`;
  const endTs = `timestamp=${end.toISOString()}`;
  return formatMessage('CHATHISTORY', ['BETWEEN', target, startTs, endTs, String(limit)]);
}

// NickServ / Account management commands

/**
 * Create a NickServ REGISTER command (via PRIVMSG)
 */
export function nsRegister(password: string, email?: string): string {
  const msg = email ? `REGISTER ${password} ${email}` : `REGISTER ${password}`;
  return privmsg('NickServ', msg);
}

/**
 * Create a NickServ IDENTIFY command (via PRIVMSG)
 */
export function nsIdentify(password: string, account?: string): string {
  const msg = account ? `IDENTIFY ${account} ${password}` : `IDENTIFY ${password}`;
  return privmsg('NickServ', msg);
}

/**
 * Create a NickServ INFO command (via PRIVMSG)
 */
export function nsInfo(nickname?: string): string {
  return privmsg('NickServ', nickname ? `INFO ${nickname}` : 'INFO');
}
