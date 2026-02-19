/**
 * IRC protocol types for IRCv3 compliance
 */

/** Message tags (IRCv3) */
export type MessageTags = Record<string, string | true>;

/** Parsed IRC message */
export interface IRCMessage {
  /** Message tags (IRCv3) */
  tags: MessageTags;
  /** Source prefix (nick!user@host or server name) */
  prefix: string | null;
  /** Command (e.g., PRIVMSG, JOIN, 001) */
  command: string;
  /** Command parameters */
  params: string[];
  /** Raw message string */
  raw: string;
}

/** Parsed prefix (nick!user@host) */
export interface ParsedPrefix {
  nick: string;
  user: string | null;
  host: string | null;
}

/** Connection state */
export type ConnectionState =
  | 'disconnected'
  | 'connecting'
  | 'registering'
  | 'authenticating'
  | 'connected';

/** IRCv3 capabilities we care about */
export type IRCCapability =
  | 'sasl'
  | 'message-tags'
  | 'server-time'
  | 'batch'
  | 'echo-message'
  | 'draft/chathistory'
  | 'chathistory'
  | 'labeled-response'
  | 'account-tag'
  | 'away-notify'
  | 'extended-join'
  | 'draft/account-registration'
  | 'draft/message-redaction';

/** SASL mechanism */
export type SASLMechanism = 'SCRAM-SHA-256' | 'PLAIN' | 'EXTERNAL';

/** IRC client configuration */
export interface IRCClientConfig {
  /** Server WebSocket URL (e.g., ws://localhost:6698) */
  url: string;
  /** Nickname to use */
  nick: string;
  /** Username (ident) */
  user?: string;
  /** Real name */
  realname?: string;
  /** Account name for SASL auth */
  account?: string;
  /** Password for SASL auth */
  password?: string;
  /** SASL mechanism (default: SCRAM-SHA-256) */
  saslMechanism?: SASLMechanism;
  /** Capabilities to request (overrides defaults if provided) */
  capabilities?: IRCCapability[];
  /** Extra capabilities to add to defaults */
  extraCapabilities?: IRCCapability[];
  /** Auto-reconnect on disconnect */
  autoReconnect?: boolean;
  /** Reconnect delay in ms */
  reconnectDelay?: number;
  /** Register a new account instead of logging in */
  registerMode?: boolean;
}

/** IRC client events */
export interface IRCClientEvents {
  /** Connection state changed */
  stateChange: (state: ConnectionState) => void;
  /** Raw message received */
  raw: (message: IRCMessage) => void;
  /** PRIVMSG received */
  privmsg: (target: string, nick: string, message: string, tags: MessageTags) => void;
  /** NOTICE received */
  notice: (target: string, nick: string, message: string, tags: MessageTags) => void;
  /** JOIN event */
  join: (channel: string, nick: string) => void;
  /** PART event */
  part: (channel: string, nick: string, reason?: string) => void;
  /** QUIT event */
  quit: (nick: string, reason?: string) => void;
  /** KICK event */
  kick: (channel: string, nick: string, by: string, reason?: string) => void;
  /** NICK change */
  nick: (oldNick: string, newNick: string) => void;
  /** MODE change */
  mode: (target: string, modes: string, params: string[]) => void;
  /** TOPIC change */
  topic: (channel: string, topic: string, setter?: string) => void;
  /** Channel NAMES list */
  names: (channel: string, names: ChannelMember[]) => void;
  /** WHO response */
  who: (channel: string, users: WhoEntry[]) => void;
  /** WHOIS response */
  whois: (info: WhoisInfo) => void;
  /** Error from server */
  error: (error: Error) => void;
  /** Registered successfully (001 received) */
  registered: (nick: string) => void;
  /** Account registration succeeded (REGISTER command) */
  accountRegistered: (account: string) => void;
  /** MOTD received */
  motd: (lines: string[]) => void;
  /** Batch of messages (e.g., history) */
  batch: (type: string, messages: IRCMessage[]) => void;
  /** AWAY status change */
  away: (nick: string, message?: string) => void;
  /** Capability negotiation complete */
  capEnd: (caps: IRCCapability[]) => void;
  /** Message redacted (deleted) */
  redact: (target: string, msgid: string, nick: string, reason?: string) => void;
}

/** Channel member from NAMES reply */
export interface ChannelMember {
  nick: string;
  prefix: string; // @, +, etc.
  modes: string[];
}

/** WHO response entry */
export interface WhoEntry {
  channel: string;
  user: string;
  host: string;
  server: string;
  nick: string;
  flags: string;
  hopcount: number;
  realname: string;
  account?: string;
}

/** WHOIS response entry */
export interface WhoisInfo {
  nick: string;
  user?: string;
  host?: string;
  realname?: string;
  server?: string;
  serverInfo?: string;
  channels?: string[];
  account?: string;
  idle?: number;
  signon?: number;
  isOper?: boolean;
}

/** Numeric reply codes */
export const RPL = {
  WELCOME: '001',
  YOURHOST: '002',
  CREATED: '003',
  MYINFO: '004',
  ISUPPORT: '005',
  MOTDSTART: '375',
  MOTD: '372',
  ENDOFMOTD: '376',
  NAMREPLY: '353',
  ENDOFNAMES: '366',
  WHOREPLY: '352',
  ENDOFWHO: '315',
  TOPIC: '332',
  TOPICWHOTIME: '333',
  NOTOPIC: '331',
  CHANNELMODEIS: '324',
  CREATIONTIME: '329',
  WHOISUSER: '311',
  WHOISSERVER: '312',
  WHOISOPERATOR: '313',
  WHOISIDLE: '317',
  ENDOFWHOIS: '318',
  WHOISCHANNELS: '319',
  WHOISACCOUNT: '330',
  LOGGEDIN: '900',
  LOGGEDOUT: '901',
  SASLSUCCESS: '903',
  SASLFAIL: '904',
  SASLTOOLONG: '905',
  SASLABORTED: '906',
  SASLALREADY: '907',
  SASLMECHS: '908',
} as const;

/** Error reply codes */
export const ERR = {
  NOSUCHNICK: '401',
  NOSUCHSERVER: '402',
  NOSUCHCHANNEL: '403',
  CANNOTSENDTOCHAN: '404',
  TOOMANYCHANNELS: '405',
  WASNOSUCHNICK: '406',
  TOOMANYTARGETS: '407',
  NOORIGIN: '409',
  NORECIPIENT: '411',
  NOTEXTTOSEND: '412',
  NOTOPLEVEL: '413',
  WILDTOPLEVEL: '414',
  UNKNOWNCOMMAND: '421',
  NOMOTD: '422',
  NONICKNAMEGIVEN: '431',
  ERRONEUSNICKNAME: '432',
  NICKNAMEINUSE: '433',
  NICKCOLLISION: '436',
  USERNOTINCHANNEL: '441',
  NOTONCHANNEL: '442',
  USERONCHANNEL: '443',
  NOLOGIN: '444',
  SUMMONDISABLED: '445',
  USERSDISABLED: '446',
  NOTREGISTERED: '451',
  NEEDMOREPARAMS: '461',
  ALREADYREGISTERED: '462',
  PASSWDMISMATCH: '464',
  YOUREBANNEDCREEP: '465',
  KEYSET: '467',
  CHANNELISFULL: '471',
  UNKNOWNMODE: '472',
  INVITEONLYCHAN: '473',
  BANNEDFROMCHAN: '474',
  BADCHANNELKEY: '475',
  BADCHANMASK: '476',
  NOCHANMODES: '477',
  BANLISTFULL: '478',
  NOPRIVILEGES: '481',
  CHANOPRIVSNEEDED: '482',
  CANTKILLSERVER: '483',
  RESTRICTED: '484',
  UNIQOPPRIVSNEEDED: '485',
  NOOPERHOST: '491',
  UMODEUNKNOWNFLAG: '501',
  USERSDONTMATCH: '502',
} as const;

// ─── Channel Plugin Config ────────────────────────────────────────────────────

export interface ShortwaveChannelConfig {
  type: 'shortwave';
  enabled?: boolean;
  server: {
    url: string;
    nick: string;
    account: string;
    password: string;
    saslMechanism?: 'PLAIN';
  };
  channels: string[];
  activeChannels: string[];
  observeChannels: string[];
  mentionPatterns: string[];
}
