import WebSocket from 'ws';
/**
 * IRC WebSocket Client
 *
 * A full-featured IRC client that:
 * - Connects via WebSocket to Ergo IRCd
 * - Negotiates IRCv3 capabilities
 * - Authenticates via SASL SCRAM-SHA-256
 * - Emits typed events for all IRC messages
 * - Handles automatic reconnection
 */

import { parseMessage, parsePrefix, formatMessage } from './parser.js';
import { SCRAMClient } from './scram.js';
import * as cmd from './commands.js';
import type {
  IRCMessage,
  IRCClientConfig,
  IRCClientEvents,
  ConnectionState,
  IRCCapability,
  ChannelMember,
  WhoEntry,
  WhoisInfo,
  RPL,
} from './types.js';

type EventCallback<K extends keyof IRCClientEvents> = IRCClientEvents[K];

// Logging utilities — Node.js (no CSS colors)
const LOG_PREFIX = '[IRC]';

function logSend(message: string): void {
  console.log(`${LOG_PREFIX} >>> ${message.trim()}`);
}

function logRecv(message: string): void {
  console.log(`${LOG_PREFIX} <<< ${message.trim()}`);
}

function logState(message: string): void {
  console.log(`${LOG_PREFIX} [STATE] ${message}`);
}

function logCap(message: string): void {
  console.log(`${LOG_PREFIX} [CAP] ${message}`);
}

function logSasl(message: string): void {
  console.log(`${LOG_PREFIX} [SASL] ${message}`);
}

function logError(message: string, error?: unknown): void {
  console.error(`${LOG_PREFIX} [ERROR] ${message}`, error || '');
}

function logInfo(message: string): void {
  console.log(`${LOG_PREFIX} [INFO] ${message}`);
}

const DEFAULT_CAPABILITIES: IRCCapability[] = [
  'sasl',
  'message-tags',
  'server-time',
  'batch',
  'echo-message',
  'chathistory',
  'draft/chathistory',
  'labeled-response',
  'account-tag',
  'away-notify',
  'extended-join',
  'draft/message-redaction',
];

export class IRCClient {
  private config: IRCClientConfig;
  private socket: WebSocket | null = null;
  private state: ConnectionState = 'disconnected';
  private listeners: Map<keyof IRCClientEvents, Set<EventCallback<keyof IRCClientEvents>>> =
    new Map();

  // Capability negotiation
  private availableCaps: Set<string> = new Set();
  private enabledCaps: Set<IRCCapability> = new Set();
  private capNegotiating = false;

  // SASL
  private scramClient: SCRAMClient | null = null;
  private saslInProgress = false;
  private loggedIn = false; // True if we're authenticated (via SASL or registration)
  private scramState: 'idle' | 'client-first' | 'client-final' | 'verify' | 'done' = 'idle';
  private scramProcessing = false; // Lock to prevent concurrent AUTHENTICATE processing

  // Registration
  private registered = false;
  private currentNick: string;

  // Track joined channels for auto-rejoin after reconnect
  private joinedChannels: Set<string> = new Set();

  // Batches (for history playback, etc.)
  private batches: Map<string, { type: string; messages: IRCMessage[] }> = new Map();

  // NAMES accumulator
  private namesAccumulator: Map<string, ChannelMember[]> = new Map();

  // WHO accumulator
  private whoAccumulator: Map<string, WhoEntry[]> = new Map();

  // WHOIS accumulator
  private whoisAccumulator: Map<string, WhoisInfo> = new Map();

  // MOTD accumulator
  private motdLines: string[] = [];

  // Line buffer for incomplete messages
  private lineBuffer: string = '';

  // Reconnection
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectAttempts = 0;
  private maxReconnectAttempts = 10;
  private isReconnecting = false; // True when attempting to reconnect after a disconnect

  constructor(config: IRCClientConfig) {
    // Merge capabilities: use provided list, or defaults + extras
    const capabilities = config.capabilities 
      ?? [...DEFAULT_CAPABILITIES, ...(config.extraCapabilities ?? [])];
    
    this.config = {
      user: config.nick,
      realname: config.nick,
      capabilities,
      saslMechanism: 'SCRAM-SHA-256',
      autoReconnect: true,
      reconnectDelay: 5000,
      ...config,
    };
    this.currentNick = this.config.nick;
  }

  /**
   * Connect to the IRC server
   */
  connect(): void {
    // Guard against duplicate connection attempts
    if (this.state === 'connecting' || this.state === 'registering' || this.state === 'authenticating') {
      logInfo(`connect() called while already in state: ${this.state} - ignoring`);
      return;
    }

    if (this.socket && this.socket.readyState !== WebSocket.CLOSED) {
      logInfo('connect() called with existing open socket - ignoring');
      return;
    }

    logInfo(`Connecting to ${this.config.url}`);
    logInfo(`Config: nick=${this.config.nick}, account=${this.config.account || 'none'}, sasl=${this.config.saslMechanism}`);

    this.setState('connecting');
    // IRCv3 WebSocket spec requires subprotocol - text.ircv3.net for UTF-8 text messages
    this.socket = new WebSocket(this.config.url, 'text.ircv3.net');

    this.socket.onopen = () => {
      logInfo('WebSocket opened');
      this.onConnect();
    };

    this.socket.onmessage = (event) => {
      this.onMessage(typeof event.data === 'string' ? event.data : event.data.toString());
    };

    this.socket.onclose = (event) => {
      const closeMsg = `WebSocket closed: code=${event.code}, reason=${event.reason || 'none'}, wasClean=${event.wasClean}`;
      logInfo(closeMsg);
      // If connection was never established and closed with error code, emit detailed error
      if (!event.wasClean && this.state === 'connecting') {
        const errorMsg = `Failed to connect to ${this.config.url} - ${this.getCloseCodeReason(event.code)}`;
        this.emit('error', new Error(errorMsg));
      }
      this.onClose(event);
    };

    this.socket.onerror = (_event) => {
      // WebSocket error events don't contain details, but we can provide context
      const errorMsg = `WebSocket error connecting to ${this.config.url}`;
      logError(errorMsg);
      this.emit('error', new Error(errorMsg));
    };
  }

  /**
   * Get human-readable reason for WebSocket close code
   */
  private getCloseCodeReason(code: number): string {
    const reasons: Record<number, string> = {
      1000: 'Normal closure',
      1001: 'Going away',
      1002: 'Protocol error',
      1003: 'Unsupported data',
      1005: 'No status received',
      1006: 'Abnormal closure (server unreachable or connection refused)',
      1007: 'Invalid frame payload',
      1008: 'Policy violation',
      1009: 'Message too big',
      1010: 'Missing extension',
      1011: 'Internal error',
      1012: 'Service restart',
      1013: 'Try again later',
      1014: 'Bad gateway',
      1015: 'TLS handshake failure',
    };
    return reasons[code] || `Unknown code ${code}`;
  }

  /**
   * Disconnect from the server
   */
  disconnect(reason?: string): void {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }

    // Clear reconnect state - this is a deliberate disconnect
    this.isReconnecting = false;
    this.reconnectAttempts = 0;

    if (this.socket && this.socket.readyState === WebSocket.OPEN) {
      this.send(cmd.quit(reason));
      this.socket.close();
    }

    this.cleanup();
    this.setState('disconnected');
  }

  /**
   * Send a raw IRC command
   */
  send(message: string): void {
    if (this.socket && this.socket.readyState === WebSocket.OPEN) {
      // Don't log AUTHENTICATE payloads (they contain sensitive data)
      if (message.startsWith('AUTHENTICATE ') && !message.startsWith('AUTHENTICATE SCRAM') && !message.startsWith('AUTHENTICATE PLAIN') && message !== 'AUTHENTICATE +' && message !== 'AUTHENTICATE *') {
        logSend('AUTHENTICATE <base64-data>');
      } else {
        logSend(message);
      }
      // IRCv3 WebSocket spec (text.ircv3.net): messages should NOT have \r\n
      // WebSocket framing handles message boundaries
      this.socket.send(message);
    } else {
      logError(`Cannot send - socket not open (state: ${this.socket?.readyState})`);
    }
  }

  /**
   * Get current connection state
   */
  getState(): ConnectionState {
    return this.state;
  }

  /**
   * Get current nickname
   */
  getNick(): string {
    return this.currentNick;
  }

  /**
   * Get enabled capabilities
   */
  getCapabilities(): Set<IRCCapability> {
    return new Set(this.enabledCaps);
  }

  /**
   * Get currently joined channels
   */
  getJoinedChannels(): Set<string> {
    return new Set(this.joinedChannels);
  }

  /**
   * Check if a capability is enabled
   */
  hasCapability(cap: IRCCapability): boolean {
    return this.enabledCaps.has(cap);
  }

  // Event handling

  on<K extends keyof IRCClientEvents>(event: K, callback: EventCallback<K>): void {
    if (!this.listeners.has(event)) {
      this.listeners.set(event, new Set());
    }
    this.listeners.get(event)!.add(callback as EventCallback<keyof IRCClientEvents>);
  }

  off<K extends keyof IRCClientEvents>(event: K, callback: EventCallback<K>): void {
    this.listeners.get(event)?.delete(callback as EventCallback<keyof IRCClientEvents>);
  }

  private emit<K extends keyof IRCClientEvents>(
    event: K,
    ...args: Parameters<IRCClientEvents[K]>
  ): void {
    const callbacks = this.listeners.get(event);
    if (callbacks) {
      for (const cb of callbacks) {
        try {
          (cb as (...args: Parameters<IRCClientEvents[K]>) => void)(...args);
        } catch (err) {
          console.error(`Error in IRC event handler for ${event}:`, err);
        }
      }
    }
  }

  // Command shortcuts

  join(channel: string, key?: string): void {
    this.send(cmd.join(channel, key));
  }

  part(channel: string, reason?: string): void {
    this.send(cmd.part(channel, reason));
  }

  privmsg(target: string, message: string): void {
    // Split on newlines and send each non-empty line as a separate PRIVMSG
    // IRC protocol doesn't support newlines in a single message
    const lines = message.split('\n').filter(line => line.trim());
    for (const line of lines) {
      this.send(cmd.privmsg(target, line));
    }
  }

  notice(target: string, message: string): void {
    this.send(cmd.notice(target, message));
  }

  nick(nickname: string): void {
    this.send(cmd.nick(nickname));
  }

  who(mask: string): void {
    this.send(cmd.who(mask));
  }

  names(channel: string): void {
    this.send(cmd.names(channel));
  }

  topic(channel: string, newTopic?: string): void {
    this.send(cmd.topic(channel, newTopic));
  }

  mode(target: string, modes?: string, ...params: string[]): void {
    this.send(cmd.mode(target, modes, ...params));
  }

  away(message?: string): void {
    this.send(cmd.away(message));
  }

  /**
   * Request chat history for a channel
   */
  chathistory(channel: string, limit: number = 50): void {
    if (this.hasCapability('chathistory') || this.hasCapability('draft/chathistory')) {
      this.send(cmd.chathistoryLatest(channel, limit));
    }
  }

  /**
   * Redact (delete) a message by its msgid
   * Requires draft/message-redaction capability
   */
  redact(target: string, msgid: string, reason?: string): void {
    if (!this.hasCapability('draft/message-redaction')) {
      logError('Server does not support message redaction');
      return;
    }
    this.send(cmd.redact(target, msgid, reason));
  }

  /**
   * Register a new account with NickServ
   */
  register(password: string, email?: string): void {
    this.send(cmd.nsRegister(password, email));
  }

  /**
   * Reset the reconnect attempt counter.
   * Useful when tab becomes visible again and we want to give reconnection fresh attempts.
   */
  resetReconnect(): void {
    logInfo('Resetting reconnect attempt counter');
    this.reconnectAttempts = 0;
  }

  /**
   * Trigger an immediate reconnect attempt.
   * Resets the attempt counter and connects if currently disconnected.
   * Returns true if a reconnect was initiated, false if already connected/connecting.
   */
  retryConnect(): boolean {
    // Don't retry if we're already connected or in the process of connecting
    if (this.state !== 'disconnected') {
      logInfo(`retryConnect() called but state is ${this.state} - ignoring`);
      return false;
    }

    // Clear any pending reconnect timer
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }

    // Reset attempts and try immediately
    this.reconnectAttempts = 0;
    this.isReconnecting = true;
    logInfo('Initiating manual reconnect');
    this.connect();
    return true;
  }

  /**
   * Check if the client is currently in the reconnect loop
   */
  isInReconnectLoop(): boolean {
    return this.isReconnecting;
  }

  /**
   * Get the current reconnect attempt number
   */
  getReconnectAttempts(): number {
    return this.reconnectAttempts;
  }

  // Private methods

  private setState(state: ConnectionState): void {
    if (this.state !== state) {
      const oldState = this.state;
      this.state = state;
      logState(`${oldState} -> ${state}`);
      this.emit('stateChange', state);
    }
  }

  private onConnect(): void {
    this.setState('registering');
    this.reconnectAttempts = 0;

    // Start capability negotiation
    this.capNegotiating = true;
    this.send(cmd.capLs('302'));
  }

  private onMessage(data: string): void {
    // IRCv3 WebSocket spec (text.ircv3.net): each WebSocket message is a single IRC line
    // No need to buffer or split - just process directly
    // Strip any trailing \r\n just in case (some servers might still send them)
    const line = data.replace(/\r?\n$/, '');
    
    if (line.length === 0) return;

    // Log received message (mask AUTHENTICATE data)
    if (line.includes('AUTHENTICATE') && !line.includes('AUTHENTICATE +') && !line.includes('AUTHENTICATE *')) {
      const parts = line.split(' ');
      if (parts.length > 1 && parts[parts.length - 1].length > 20) {
        logRecv(line.substring(0, line.lastIndexOf(' ')) + ' <base64-data>');
      } else {
        logRecv(line);
      }
    } else {
      logRecv(line);
    }

    try {
      const message = parseMessage(line);
      this.handleMessage(message);
    } catch (err) {
      logError('Failed to parse IRC message:', err);
      console.error('Raw line:', line);
    }
  }

  private onClose(event: { code: number; reason: string; wasClean: boolean }): void {
    this.cleanup();
    this.setState('disconnected');

    // Attempt reconnection
    if (this.config.autoReconnect && this.reconnectAttempts < this.maxReconnectAttempts) {
      this.reconnectAttempts++;
      this.isReconnecting = true;
      const delay = this.config.reconnectDelay! * Math.min(this.reconnectAttempts, 5);
      logInfo(`Scheduling reconnect attempt ${this.reconnectAttempts}/${this.maxReconnectAttempts} in ${delay}ms`);
      this.reconnectTimer = setTimeout(() => {
        this.connect();
      }, delay);
    } else if (this.reconnectAttempts >= this.maxReconnectAttempts) {
      logInfo('Max reconnect attempts reached, giving up');
      this.isReconnecting = false;
    }
  }

  private cleanup(): void {
    this.socket = null;
    this.registered = false;
    this.saslInProgress = false;
    this.scramClient = null;
    this.scramState = 'idle';
    this.scramProcessing = false;
    this.capNegotiating = false;
    this.availableCaps.clear();
    this.enabledCaps.clear();
    this.batches.clear();
    this.namesAccumulator.clear();
    this.whoAccumulator.clear();
    this.whoisAccumulator.clear();
    this.motdLines = [];
    this.lineBuffer = '';
  }

  private handleMessage(msg: IRCMessage): void {
    // Emit raw message
    this.emit('raw', msg);

    // Handle based on command
    switch (msg.command) {
      case 'PING':
        this.send(cmd.pong(msg.params[0]));
        break;

      case 'CAP':
        this.handleCap(msg);
        break;

      case 'AUTHENTICATE':
        this.handleAuthenticate(msg);
        break;

      case 'REGISTER':
        this.handleRegister(msg);
        break;

      case 'FAIL':
        this.handleFail(msg);
        break;

      case '001': // RPL_WELCOME
        logInfo(`Registered successfully as ${msg.params[0]}`);
        this.registered = true;
        this.currentNick = msg.params[0];
        this.isReconnecting = false; // Successfully connected, clear reconnect flag
        this.reconnectAttempts = 0; // Reset counter on successful connection
        this.setState('connected');
        this.emit('registered', this.currentNick);

        // Auto-rejoin previously joined channels after reconnect
        if (this.joinedChannels.size > 0) {
          logInfo(`Auto-rejoining ${this.joinedChannels.size} channels`);
          for (const channel of this.joinedChannels) {
            this.join(channel);
          }
        }
        break;

      case '353': // RPL_NAMREPLY
        this.handleNamesReply(msg);
        break;

      case '366': // RPL_ENDOFNAMES
        this.handleEndOfNames(msg);
        break;

      case '352': // RPL_WHOREPLY
        this.handleWhoReply(msg);
        break;

      case '315': // RPL_ENDOFWHO
        this.handleEndOfWho(msg);
        break;

      case '311': // RPL_WHOISUSER
        this.handleWhoisUser(msg);
        break;

      case '312': // RPL_WHOISSERVER
        this.handleWhoisServer(msg);
        break;

      case '313': // RPL_WHOISOPERATOR
        this.handleWhoisOperator(msg);
        break;

      case '317': // RPL_WHOISIDLE
        this.handleWhoisIdle(msg);
        break;

      case '319': // RPL_WHOISCHANNELS
        this.handleWhoisChannels(msg);
        break;

      case '330': // RPL_WHOISACCOUNT
        this.handleWhoisAccount(msg);
        break;

      case '318': // RPL_ENDOFWHOIS
        this.handleEndOfWhois(msg);
        break;

      case '332': // RPL_TOPIC
        if (msg.params.length >= 2) {
          this.emit('topic', msg.params[1], msg.params[2] || '');
        }
        break;

      case '375': // RPL_MOTDSTART
        this.motdLines = [];
        break;

      case '372': // RPL_MOTD
        if (msg.params.length >= 2) {
          this.motdLines.push(msg.params[1]);
        }
        break;

      case '376': // RPL_ENDOFMOTD
      case '422': // ERR_NOMOTD
        this.emit('motd', this.motdLines);
        this.motdLines = [];
        break;

      case '900': // RPL_LOGGEDIN
        logSasl(`Logged in: ${msg.params.join(' ')}`);
        this.loggedIn = true;
        // If we got this from registration (not SASL), we're already authenticated
        // SASL will get 903 separately if in progress
        break;

      case '903': // RPL_SASLSUCCESS
        logSasl('SASL authentication successful!');
        this.saslInProgress = false;
        this.loggedIn = true;
        this.finishCapNegotiation();
        break;

      case '904': // ERR_SASLFAIL
      case '905': // ERR_SASLTOOLONG
      case '906': // ERR_SASLABORTED
        logError(`SASL failed (${msg.command}): ${msg.params.join(' ')}`);
        this.saslInProgress = false;
        this.emit('error', new Error(`SASL authentication failed: ${msg.params.join(' ')}`));
        // During reconnect, treat SASL failures as retryable (e.g., ghost session still active)
        // Just close the socket to trigger onClose() which will schedule next reconnect
        if (this.isReconnecting) {
          logInfo('SASL failed during reconnect - will retry');
          if (this.socket) {
            this.socket.close();
          }
        } else {
          // Initial login - permanent failure
          this.disconnect();
        }
        break;

      case '907': // ERR_SASLALREADY
        // Already logged in (e.g., from registration) - this is fine, continue
        logSasl('Already logged in, skipping SASL');
        this.saslInProgress = false;
        this.finishCapNegotiation();
        break;

      case '433': // ERR_NICKNAMEINUSE
        // During reconnect, nick-in-use is likely a ghost session - retry will succeed
        // once server times out the old connection
        logError(`Nickname "${this.currentNick}" is already in use`);
        this.emit('error', new Error(`Nickname "${this.currentNick}" is already in use`));
        if (this.isReconnecting) {
          logInfo('Nickname in use during reconnect - will retry (ghost session likely)');
          if (this.socket) {
            this.socket.close();
          }
        } else {
          // Initial login - permanent failure
          this.disconnect();
        }
        break;

      case 'PRIVMSG':
        this.handlePrivmsg(msg);
        break;

      case 'NOTICE':
        this.handleNotice(msg);
        break;

      case 'JOIN':
        this.handleJoin(msg);
        break;

      case 'PART':
        this.handlePart(msg);
        break;

      case 'QUIT':
        this.handleQuit(msg);
        break;

      case 'KICK':
        this.handleKick(msg);
        break;

      case 'NICK':
        this.handleNickChange(msg);
        break;

      case 'MODE':
        this.handleMode(msg);
        break;

      case 'TOPIC':
        if (msg.params.length >= 2) {
          const setter = msg.prefix ? parsePrefix(msg.prefix).nick : undefined;
          this.emit('topic', msg.params[0], msg.params[1], setter);
        }
        break;

      case 'AWAY':
        if (msg.prefix) {
          const { nick } = parsePrefix(msg.prefix);
          this.emit('away', nick, msg.params[0]);
        }
        break;

      case 'BATCH':
        this.handleBatch(msg);
        break;

      case 'REDACT':
        // Message redaction (IRCv3 draft/message-redaction)
        if (msg.params.length >= 2 && msg.prefix) {
          const { nick } = parsePrefix(msg.prefix);
          const target = msg.params[0];
          const msgid = msg.params[1];
          const reason = msg.params[2];
          this.emit('redact', target, msgid, nick, reason);
        }
        break;

      case 'ERROR':
        this.emit('error', new Error(msg.params.join(' ')));
        break;
    }
  }

  private handleRegister(msg: IRCMessage): void {
    // REGISTER SUCCESS <account> <message>
    const subcommand = msg.params[0];
    if (subcommand === 'SUCCESS') {
      const account = msg.params[1];
      const message = msg.params.slice(2).join(' ');
      logInfo(`Account registered successfully: ${account} - ${message}`);
      this.emit('accountRegistered', account);

      // Check if Ergo already logged us in (900 RPL_LOGGEDIN comes with REGISTER SUCCESS)
      if (this.loggedIn) {
        logCap('Already logged in from registration, skipping SASL');
        this.finishCapNegotiation();
        return;
      }

      // Otherwise proceed with SASL authentication using the new account
      if (this.enabledCaps.has('sasl') && this.config.password) {
        logCap('Account registered, starting SASL authentication');
        // Update config to use the new account for SASL
        this.config.account = account;
        this.startSasl();
      } else {
        this.finishCapNegotiation();
      }
    }
    // FAIL is handled separately
  }

  private handleFail(msg: IRCMessage): void {
    // FAIL <command> <code> <context> <description>
    const failedCommand = msg.params[0];
    const code = msg.params[1];
    const context = msg.params[2];
    const description = msg.params.slice(3).join(' ');

    if (failedCommand === 'REGISTER') {
      logError(`Account registration failed: ${code} - ${description}`);
      this.emit('error', new Error(`Registration failed: ${description || code}`));
      // Registration failures are always permanent (can't create duplicate account)
      this.disconnect();
    } else {
      // Log other FAIL messages
      logError(`Command failed: ${failedCommand} ${code} ${context} - ${description}`);
    }
  }

  private handleCap(msg: IRCMessage): void {
    const subcommand = msg.params[1];

    switch (subcommand) {
      case 'LS':
      case 'NEW': {
        // Parse available capabilities
        const capsStr = msg.params[msg.params.length - 1];
        for (const cap of capsStr.split(' ')) {
          const [name] = cap.split('=');
          if (name) this.availableCaps.add(name);
        }

        // If LS continues (params[2] === '*'), wait for more
        if (msg.params[2] === '*') {
          logCap('CAP LS continues, waiting for more...');
          return;
        }

        logCap(`Server capabilities: ${Array.from(this.availableCaps).join(', ')}`);

        // Request capabilities we want
        const toRequest = (this.config.capabilities || []).filter((cap) =>
          this.availableCaps.has(cap)
        );

        logCap(`Requesting capabilities: ${toRequest.join(', ')}`);

        if (toRequest.length > 0) {
          this.send(cmd.capReq(toRequest));
        } else {
          logCap('No capabilities to request, finishing negotiation');
          this.finishCapNegotiation();
        }
        break;
      }

      case 'ACK': {
        // Capabilities were enabled
        const capsStr = msg.params[msg.params.length - 1];
        for (const cap of capsStr.split(' ')) {
          const name = cap.replace(/^-/, '') as IRCCapability;
          if (cap.startsWith('-')) {
            this.enabledCaps.delete(name);
          } else {
            this.enabledCaps.add(name);
          }
        }

        logCap(`Enabled capabilities: ${Array.from(this.enabledCaps).join(', ')}`);

        // Registration mode: create account before SASL
        if (this.config.registerMode && this.config.password) {
          if (this.enabledCaps.has('draft/account-registration' as IRCCapability)) {
            logCap('Register mode: sending NICK then REGISTER');
            // Need to send NICK before REGISTER (spec requirement)
            this.send(cmd.nick(this.config.nick));
            // REGISTER * <email|*> <password> - * for account = current nick, * for no email
            this.send(`REGISTER * * ${this.config.password}`);
            // Wait for REGISTER response - don't finish cap negotiation yet
            return;
          } else {
            logError('Server does not support account registration');
            this.emit('error', new Error('Server does not support account registration'));
            this.disconnect();
            return;
          }
        }

        // Start SASL if enabled and we have credentials
        if (
          this.enabledCaps.has('sasl') &&
          this.config.account &&
          this.config.password &&
          !this.saslInProgress
        ) {
          logCap('SASL enabled, starting authentication');
          this.startSasl();
        } else {
          if (!this.enabledCaps.has('sasl')) {
            logCap('SASL not enabled by server');
          } else if (!this.config.account || !this.config.password) {
            logCap('No credentials provided, skipping SASL');
          }
          this.finishCapNegotiation();
        }
        break;
      }

      case 'NAK': {
        // Capabilities were rejected - continue anyway
        logCap(`Capabilities rejected: ${msg.params[msg.params.length - 1]}`);
        this.finishCapNegotiation();
        break;
      }
    }
  }

  private startSasl(): void {
    this.saslInProgress = true;
    this.setState('authenticating');

    logSasl(`Starting SASL authentication with mechanism: ${this.config.saslMechanism}`);

    if (this.config.saslMechanism === 'SCRAM-SHA-256') {
      this.scramClient = new SCRAMClient();
      this.scramState = 'idle';
      this.scramProcessing = false;
      logSasl('Initialized SCRAM client, sending AUTHENTICATE SCRAM-SHA-256');
      this.send(cmd.authenticate('SCRAM-SHA-256'));
    } else if (this.config.saslMechanism === 'PLAIN') {
      logSasl('Sending AUTHENTICATE PLAIN');
      this.send(cmd.authenticate('PLAIN'));
    } else {
      logError(`Unsupported SASL mechanism: ${this.config.saslMechanism}`);
      this.emit('error', new Error(`Unsupported SASL mechanism: ${this.config.saslMechanism}`));
      this.finishCapNegotiation();
    }
  }

  private handleAuthenticate(msg: IRCMessage): void {
    const data = msg.params[0];

    if (this.config.saslMechanism === 'SCRAM-SHA-256' && this.scramClient) {
      this.handleScramAuthenticate(data);
    } else if (this.config.saslMechanism === 'PLAIN') {
      this.handlePlainAuthenticate(data);
    }
  }

  private async handleScramAuthenticate(data: string): Promise<void> {
    if (!this.scramClient || !this.config.account || !this.config.password) {
      logSasl('SCRAM: Missing client, account, or password');
      return;
    }

    // Prevent concurrent processing of AUTHENTICATE messages
    if (this.scramProcessing) {
      logSasl('SCRAM: Ignoring AUTHENTICATE while processing previous message');
      return;
    }

    // Check if we're already done
    if (this.scramState === 'done') {
      logSasl('SCRAM: Already done, ignoring message');
      return;
    }

    this.scramProcessing = true;
    logSasl(`SCRAM state: ${this.scramState}, received data: ${data === '+' ? '+' : '<base64>'}`);

    try {
      if (data === '+' && this.scramState === 'idle') {
        // Server ready - send client-first-message
        logSasl('SCRAM: Server ready, sending client-first-message');
        this.scramState = 'client-first';
        const clientFirst = this.scramClient.start(this.config.account, this.config.password);
        logSasl(`SCRAM: client-first-message: ${clientFirst}`);
        this.send(cmd.authenticate(btoa(clientFirst)));
      } else if (this.scramState === 'client-first') {
        // Decode server-first-message
        const serverMsg = atob(data);
        logSasl(`SCRAM: Received server-first-message: ${serverMsg}`);

        if (serverMsg.startsWith('v=')) {
          // Unexpected server-final at this stage
          logError('SCRAM: Unexpected server-final message at client-first stage');
          this.emit('error', new Error('SCRAM: Unexpected server-final message'));
          this.send(cmd.authenticate('*'));
          this.scramState = 'done';
        } else {
          // Server-first-message - respond with client-final
          logSasl('SCRAM: Processing server-first, generating client-final-message');
          this.scramState = 'client-final';
          const clientFinal = await this.scramClient.processServerFirst(serverMsg);
          logSasl(`SCRAM: client-final-message: ${clientFinal}`);
          this.send(cmd.authenticate(btoa(clientFinal)));
        }
      } else if (this.scramState === 'client-final') {
        // Decode server-final-message
        const serverMsg = atob(data);
        logSasl(`SCRAM: Received server-final-message: ${serverMsg}`);

        if (serverMsg.startsWith('v=')) {
          // Server-final-message - verify
          logSasl('SCRAM: Verifying server signature');
          this.scramState = 'verify';
          const valid = await this.scramClient.verifyServerFinal(serverMsg);
          if (!valid) {
            logError('SCRAM: Server verification failed');
            this.emit('error', new Error('SCRAM server verification failed'));
            this.send(cmd.authenticate('*'));
          } else {
            logSasl('SCRAM: Server verified successfully, sending completion');
            // Send empty response to complete
            this.send(cmd.authenticate('+'));
          }
          this.scramState = 'done';
        } else {
          // Unexpected message
          logError(`SCRAM: Expected server-final message, got: ${serverMsg}`);
          this.emit('error', new Error('SCRAM: Expected server-final message'));
          this.send(cmd.authenticate('*'));
          this.scramState = 'done';
        }
      } else {
        logSasl(`SCRAM: Unexpected state ${this.scramState} with data ${data === '+' ? '+' : '<base64>'}`);
      }
    } catch (err) {
      logError('SCRAM: Exception during authentication', err);
      this.emit('error', err instanceof Error ? err : new Error(String(err)));
      this.send(cmd.authenticate('*')); // Abort
      this.scramState = 'done';
    } finally {
      this.scramProcessing = false;
    }
  }

  private handlePlainAuthenticate(data: string): void {
    if (data === '+') {
      // Server ready - send credentials
      const credentials = `\0${this.config.account}\0${this.config.password}`;
      this.send(cmd.authenticate(btoa(credentials)));
    }
  }

  private finishCapNegotiation(): void {
    if (!this.capNegotiating) {
      logCap('finishCapNegotiation called but not negotiating');
      return;
    }
    this.capNegotiating = false;

    logCap(`Finishing CAP negotiation, enabled: ${Array.from(this.enabledCaps).join(', ')}`);
    this.emit('capEnd', Array.from(this.enabledCaps));

    // Send CAP END, NICK and USER
    logInfo('Sending CAP END, NICK, and USER');
    this.send(cmd.capEnd());
    this.send(cmd.nick(this.config.nick));
    this.send(cmd.user(this.config.user!, this.config.realname!));
  }

  private handlePrivmsg(msg: IRCMessage): void {
    if (!msg.prefix || msg.params.length < 2) return;

    const { nick } = parsePrefix(msg.prefix);
    const target = msg.params[0];
    const message = msg.params[1];

    // Handle batched messages
    const batchId = msg.tags['batch'];
    if (typeof batchId === 'string' && this.batches.has(batchId)) {
      this.batches.get(batchId)!.messages.push(msg);
      return;
    }

    this.emit('privmsg', target, nick, message, msg.tags);
  }

  private handleNotice(msg: IRCMessage): void {
    if (msg.params.length < 2) return;

    const nick = msg.prefix ? parsePrefix(msg.prefix).nick : '';
    const target = msg.params[0];
    const message = msg.params[1];

    this.emit('notice', target, nick, message, msg.tags);
  }

  private handleJoin(msg: IRCMessage): void {
    if (!msg.prefix || msg.params.length < 1) return;

    const { nick } = parsePrefix(msg.prefix);
    const channel = msg.params[0];

    // Track our own joins for auto-rejoin
    if (nick === this.currentNick) {
      this.joinedChannels.add(channel);
    }

    this.emit('join', channel, nick);
  }

  private handlePart(msg: IRCMessage): void {
    if (!msg.prefix || msg.params.length < 1) return;

    const { nick } = parsePrefix(msg.prefix);
    const channel = msg.params[0];
    const reason = msg.params[1];

    // Track our own parts
    if (nick === this.currentNick) {
      this.joinedChannels.delete(channel);
    }

    this.emit('part', channel, nick, reason);
  }

  private handleQuit(msg: IRCMessage): void {
    if (!msg.prefix) return;

    const { nick } = parsePrefix(msg.prefix);
    const reason = msg.params[0];

    this.emit('quit', nick, reason);
  }

  private handleKick(msg: IRCMessage): void {
    if (!msg.prefix || msg.params.length < 2) return;

    const { nick: kicker } = parsePrefix(msg.prefix);
    const channel = msg.params[0];
    const kicked = msg.params[1];
    const reason = msg.params[2];

    // Track our own kicks
    if (kicked === this.currentNick) {
      this.joinedChannels.delete(channel);
    }

    this.emit('kick', channel, kicked, kicker, reason);
  }

  private handleNickChange(msg: IRCMessage): void {
    if (!msg.prefix || msg.params.length < 1) return;

    const { nick: oldNick } = parsePrefix(msg.prefix);
    const newNick = msg.params[0];

    // Update our nick if it's us
    if (oldNick === this.currentNick) {
      this.currentNick = newNick;
    }

    this.emit('nick', oldNick, newNick);
  }

  private handleMode(msg: IRCMessage): void {
    if (msg.params.length < 2) return;

    const target = msg.params[0];
    const modes = msg.params[1];
    const params = msg.params.slice(2);

    this.emit('mode', target, modes, params);
  }

  private handleNamesReply(msg: IRCMessage): void {
    // :server 353 nick = #channel :@op +voice regular
    if (msg.params.length < 4) return;

    const channel = msg.params[2];
    const namesStr = msg.params[3];

    if (!this.namesAccumulator.has(channel)) {
      this.namesAccumulator.set(channel, []);
    }

    for (const name of namesStr.split(' ')) {
      if (!name) continue;

      let prefix = '';
      let nick = name;

      // Extract prefix (@, +, etc.)
      const prefixChars = ['~', '&', '@', '%', '+'];
      while (prefixChars.includes(nick[0])) {
        prefix += nick[0];
        nick = nick.slice(1);
      }

      const modes: string[] = [];
      if (prefix.includes('@')) modes.push('o');
      if (prefix.includes('+')) modes.push('v');
      if (prefix.includes('%')) modes.push('h');
      if (prefix.includes('&')) modes.push('a');
      if (prefix.includes('~')) modes.push('q');

      this.namesAccumulator.get(channel)!.push({ nick, prefix, modes });
    }
  }

  private handleEndOfNames(msg: IRCMessage): void {
    if (msg.params.length < 2) return;

    const channel = msg.params[1];
    const members = this.namesAccumulator.get(channel) || [];

    this.emit('names', channel, members);
    this.namesAccumulator.delete(channel);
  }

  private handleWhoReply(msg: IRCMessage): void {
    // :server 352 nick channel user host server nick flags :hopcount realname
    if (msg.params.length < 8) return;

    const channel = msg.params[1];
    const user = msg.params[2];
    const host = msg.params[3];
    const server = msg.params[4];
    const nick = msg.params[5];
    const flags = msg.params[6];
    const trailing = msg.params[7];

    // Parse hopcount and realname from trailing
    const spaceIdx = trailing.indexOf(' ');
    const hopcount = parseInt(trailing.slice(0, spaceIdx), 10);
    const realname = trailing.slice(spaceIdx + 1);

    // Account may be in tags (IRCv3)
    const account = typeof msg.tags['account'] === 'string' ? msg.tags['account'] : undefined;

    if (!this.whoAccumulator.has(channel)) {
      this.whoAccumulator.set(channel, []);
    }

    this.whoAccumulator.get(channel)!.push({
      channel,
      user,
      host,
      server,
      nick,
      flags,
      hopcount,
      realname,
      account,
    });
  }

  private handleEndOfWho(msg: IRCMessage): void {
    if (msg.params.length < 2) return;

    const channel = msg.params[1];
    const users = this.whoAccumulator.get(channel) || [];

    this.emit('who', channel, users);
    this.whoAccumulator.delete(channel);
  }

  // WHOIS handlers
  private handleWhoisUser(msg: IRCMessage): void {
    // :server 311 me nick user host * :realname
    if (msg.params.length < 6) return;
    const nick = msg.params[1];
    const user = msg.params[2];
    const host = msg.params[3];
    const realname = msg.params[5];

    if (!this.whoisAccumulator.has(nick)) {
      this.whoisAccumulator.set(nick, { nick });
    }
    const info = this.whoisAccumulator.get(nick)!;
    info.user = user;
    info.host = host;
    info.realname = realname;
  }

  private handleWhoisServer(msg: IRCMessage): void {
    // :server 312 me nick server :serverinfo
    if (msg.params.length < 4) return;
    const nick = msg.params[1];
    const server = msg.params[2];
    const serverInfo = msg.params[3];

    if (!this.whoisAccumulator.has(nick)) {
      this.whoisAccumulator.set(nick, { nick });
    }
    const info = this.whoisAccumulator.get(nick)!;
    info.server = server;
    info.serverInfo = serverInfo;
  }

  private handleWhoisOperator(msg: IRCMessage): void {
    // :server 313 me nick :is an IRC operator
    if (msg.params.length < 2) return;
    const nick = msg.params[1];

    if (!this.whoisAccumulator.has(nick)) {
      this.whoisAccumulator.set(nick, { nick });
    }
    this.whoisAccumulator.get(nick)!.isOper = true;
  }

  private handleWhoisIdle(msg: IRCMessage): void {
    // :server 317 me nick idle signon :seconds idle, signon time
    if (msg.params.length < 4) return;
    const nick = msg.params[1];
    const idle = parseInt(msg.params[2], 10);
    const signon = parseInt(msg.params[3], 10);

    if (!this.whoisAccumulator.has(nick)) {
      this.whoisAccumulator.set(nick, { nick });
    }
    const info = this.whoisAccumulator.get(nick)!;
    info.idle = idle;
    info.signon = signon;
  }

  private handleWhoisChannels(msg: IRCMessage): void {
    // :server 319 me nick :@#channel +#channel2
    if (msg.params.length < 3) return;
    const nick = msg.params[1];
    const channelsStr = msg.params[2];

    if (!this.whoisAccumulator.has(nick)) {
      this.whoisAccumulator.set(nick, { nick });
    }
    const info = this.whoisAccumulator.get(nick)!;
    info.channels = channelsStr.split(' ').filter(Boolean);
  }

  private handleWhoisAccount(msg: IRCMessage): void {
    // :server 330 me nick account :is logged in as
    if (msg.params.length < 3) return;
    const nick = msg.params[1];
    const account = msg.params[2];

    if (!this.whoisAccumulator.has(nick)) {
      this.whoisAccumulator.set(nick, { nick });
    }
    this.whoisAccumulator.get(nick)!.account = account;
  }

  private handleEndOfWhois(msg: IRCMessage): void {
    // :server 318 me nick :End of WHOIS list
    if (msg.params.length < 2) return;
    const nick = msg.params[1];

    const info = this.whoisAccumulator.get(nick);
    if (info) {
      this.emit('whois', info);
      this.whoisAccumulator.delete(nick);
    }
  }

  private handleBatch(msg: IRCMessage): void {
    if (msg.params.length < 1) return;

    const ref = msg.params[0];

    if (ref.startsWith('+')) {
      // Start batch
      const batchId = ref.slice(1);
      const type = msg.params[1] || '';
      this.batches.set(batchId, { type, messages: [] });
    } else if (ref.startsWith('-')) {
      // End batch
      const batchId = ref.slice(1);
      const batch = this.batches.get(batchId);
      if (batch) {
        this.emit('batch', batch.type, batch.messages);
        this.batches.delete(batchId);
      }
    }
  }
}

export { cmd };
