/**
 * src/runtime/config-types.ts
 *
 * Typed configuration for the Eta runtime boot() function.
 *
 * This replaces the loosely-typed JSON config with a proper TypeScript
 * interface. The entry point (eta.js) imports boot() and passes a
 * strongly-typed config object — no more JSON parsing or field plucking.
 *
 * Plugin configs are opaque to the runtime: each channel/module defines
 * its own config shape. The runtime just passes them through.
 */

// ─── Provider Config ──────────────────────────────────────────────────────────

export interface AnthropicProviderConfig {
  id: string;
  type: 'anthropic';
  apiKey: string;
  defaultModel?: string;
}

export interface OpenAICompatProviderConfig {
  id: string;
  type: 'openai-compat';
  apiKey: string;
  baseUrl: string;
  defaultModel?: string;
}

export type ProviderConfig = AnthropicProviderConfig | OpenAICompatProviderConfig;

// ─── Channel Config ───────────────────────────────────────────────────────────

/**
 * Channel configs are plugin-defined. The runtime only cares about
 * `type` and `enabled`. Everything else is passed to the plugin's
 * constructor/factory.
 */
export interface BaseChannelConfig {
  type: string;
  enabled?: boolean;
}

export interface TelegramChannelConfig extends BaseChannelConfig {
  type: 'telegram';
  token: string;
  allowlist?: number[];
  streamDebounceMs?: number;
}

export interface BrowserChannelConfig extends BaseChannelConfig {
  type: 'browser';
  token?: string;
  port?: number;
  users?: Array<{
    username: string;
    password: string;
    contactId?: string;
  }>;
}

export interface MeshHubChannelConfig extends BaseChannelConfig {
  type: 'mesh-hub';
  port: number;
  bindAddress: string;
  keyPath: string;
  peerId?: string;
  trustedPeers?: Record<string, { publicKey: string; capabilities?: string[]; description?: string; acceptTasksFrom?: string[]; sendTasksTo?: string[] }>;
  trustedPeersPath?: string;
  allowRegistration?: boolean;
  /** Peer IDs allowed to send tasks to the hub itself. Absent = unrestricted. */
  acceptTasksFrom?: string[];
}

export interface MeshSpokeServiceConfig {
  id: string;
  baseUrl: string;
  taskTypes: string[];
}

export interface MeshSpokeChannelConfig extends BaseChannelConfig {
  type: 'mesh-spoke';
  hubUrl: string;
  peerId: string;
  keyPath: string;
  hubPublicKey?: string;
  capabilities: string[];
  reconnectIntervalMs?: number;
  services?: MeshSpokeServiceConfig[];
  /** Peer IDs this spoke accepts tasks from. Absent = unrestricted. */
  acceptTasksFrom?: string[];
}

export type ChannelConfig =
  | TelegramChannelConfig
  | BrowserChannelConfig
  | MeshHubChannelConfig
  | MeshSpokeChannelConfig
  | BaseChannelConfig;

// ─── Persona Config ───────────────────────────────────────────────────────────

export interface PersonaConfig {
  /** Base system prompt file (relative to workspace) */
  basePrompt?: string;
  /** Additional context files injected into system prompt */
  contextFiles?: string[];
  /** "auto" = today + yesterday daily logs, "today" = today only, or explicit list */
  memoryFiles?: 'auto' | 'today' | string[];
  /** Enable MEMORY.md long-term memory injection */
  longTermMemory?: boolean;
  /**
   * Related sessions whose recent messages should be injected into this session's
   * volatile system prompt context. Lets the agent see what happened in other
   * conversations (e.g. group chat context while in a DM).
   *
   * Only user and assistant text messages are included — tool calls/results are
   * skipped to keep the context window lean.
   */
  relatedSessions?: RelatedSessionConfig[];
}

export interface RelatedSessionConfig {
  /** Session key to pull messages from (e.g. "main:telegram:-1001234567890") */
  sessionKey: string;
  /** Human-readable label shown in the context block (e.g. "Trio group chat") */
  label: string;
  /** Number of recent text messages to include (default: 10) */
  lastN?: number;
}

// ─── Scheduler Config ─────────────────────────────────────────────────────────

export interface SchedulerConfig {
  schedulerDir?: string;
  tickIntervalMs?: number;
  defaultTimeoutSeconds?: number;
  heartbeatIntervalMs?: number;
  heartbeatPrompt?: string;
  mainSessionKey?: string;
}

// ─── Root Config ──────────────────────────────────────────────────────────────

export interface EtaConfig {
  /** Agent identity */
  name: string;
  id?: string;

  /** Primary model alias */
  model: string;
  /** Fallback model aliases (tried in order) */
  fallbacks?: string[];

  /** Model alias → actual model ID (string) or config object with per-model settings */
  aliases?: Record<string, string | {
    model: string;
    maxTokens?: number;
    /** Thinking API mode: 'adaptive' for Claude 4.7+, 'extended' (default) for earlier */
    thinking?: 'adaptive' | 'extended';
  }>;

  /** Context window size for the primary model */
  contextWindow?: number;
  /** Compaction threshold (0-1, fraction of context window) */
  compactionThreshold?: number;
  /** Max tool iterations per inference loop */
  maxToolIterations?: number;

  /** Workspace directory (where SOUL.md, memory/, etc. live) */
  workspaceDir?: string;
  /** Session storage directory */
  sessionsDir?: string;

  /** Persona / system prompt configuration */
  persona?: PersonaConfig;

  /** LLM providers */
  providers: ProviderConfig[];

  /** Channel plugins */
  channels?: ChannelConfig[];

  /** Scheduler configuration */
  scheduler?: SchedulerConfig;

  /** Voice transcription (M14) — transcribe incoming audio via Whisper */
  voice?: {
    enabled: boolean;
    /** HuggingFace model ID. Default: 'Xenova/whisper-tiny.en' */
    model?: string;
  };

  /**
   * Custom instructions for the forced progress summary when context ceiling is hit.
   * Your rules for good remembering. If not set, a sensible default is used.
   *
   * Example: "Preserve tool call results and decision rationale. Focus on actionable
   * state, not emotional context. Use memory_write to save critical findings."
   */
  compactionInstructions?: string;

  /**
   * Chat relay configuration — bridges bot-to-bot messages over the mesh network.
   *
   * Telegram's Bot API prevents bots from seeing each other's messages in groups.
   * This relay works around that: when this bot sends a message to a configured
   * group chat, it also relays the content over the mesh to the specified peer(s).
   * The receiving bot injects the relayed message as a passive context message.
   *
   * Each entry maps a group chat session key to the mesh peer IDs that should
   * receive relayed copies of messages sent to that chat.
   */
  chatRelay?: ChatRelayConfig[];

  /** Group chat behavior tuning */
  groupChat?: GroupChatConfig;

  /** DM message burst accumulation — prevents split-paste messages from triggering N separate inferences */
  dmBurst?: DmBurstConfig;

  /**
   * Inference mode presets for /mode command and study_start tool.
   * Each preset bundles model, thinking budget, and maxTokens.
   */
  modes?: Record<string, {
    model: string;
    thinking: number;
    maxTokens: number;
    /** Effort level for adaptive thinking. When set, overrides numeric 'thinking'. */
    effort?: 'low' | 'medium' | 'high' | 'xhigh' | 'max';
    /** Per-mode lease override */
    lease?: { type: 'turns'; turns: number };
  }>;

  /**
   * Default lease for mode switches when not explicitly specified.
   * Default: { type: 'turns', turns: 10 }
   */
  defaultLease?: {
    type: 'turns' | 'time' | 'until-idle' | 'sticky';
    turns?: number;
    durationMs?: number;
    idleMs?: number;
  };
}

export interface GroupChatConfig {
  /** Max times to defer restart when new messages keep arriving (default: 3) */
  maxDeferrals?: number;
  /** Base delay in ms before starting inference on untagged group messages (default: 2000).
   *  Lower values = respond first in multi-bot chats.
   *  Also used as base for expanding delay on restarts (grows by this amount per deferral). */
  baseDelayMs?: number;
  /** Jitter range in ms added to baseDelayMs (default: 1000).
   *  Final delay = baseDelayMs + random(0, jitterMs).
   *  Keep ranges non-overlapping between bots to avoid collisions. */
  jitterMs?: number;
  /** Initial delay range in ms before first inference in group (default: 2000-5000) */
  initialDelayMs?: number;
}

export interface DmBurstConfig {
  /**
   * Debounce window in ms for DM messages (default: 1500).
   *
   * When a DM message arrives and no inference is in-flight, the runtime waits
   * this long for additional messages before starting inference. This handles
   * Telegram's behavior of splitting long pastes into multiple messages.
   *
   * Set to 0 to disable (legacy behavior: immediate inference on first message).
   */
  windowMs?: number;
}

export interface ChatRelayConfig {
  /** Session key pattern to relay (e.g. "telegram:-1001234567890") */
  sessionKey: string;
  /** Mesh peer IDs to relay messages to */
  peers: string[];
  /** This bot's display name in relayed messages */
  botName?: string;
  /** Telegram bot username (e.g. "MicroOrch_Spiralbot") — used for @mention detection in relayed messages */
  botUsername?: string;
}
