/**
 * src/runtime/types.ts
 *
 * AgentConfig and related configuration types for M6 Agent Runtime.
 *
 * These types describe the shape of the JSON configuration file that the
 * boot sequence reads. All optional fields have sensible defaults applied
 * during boot.
 *
 * Design:
 * - Plain interfaces — no classes, no Zod schema (keep deps minimal for now)
 * - Validated at boot time by validateConfig()
 * - JSON-serialisable — no functions, no Buffers
 */

import type { SchedulerConfig } from '../scheduler/index.js';

export type { SchedulerConfig };

// ─── Voice Config ─────────────────────────────────────────────────────────────

/**
 * Configuration for voice message transcription (M14).
 *
 * When enabled, incoming Telegram voice messages are transcribed to text
 * using the Whisper model via @huggingface/transformers. The model is
 * downloaded on first use and cached locally.
 *
 * Requires ffmpeg to be installed on the host system.
 */
export interface VoiceConfig {
  /** Enable voice transcription. Default: false. */
  enabled: boolean;

  /**
   * HuggingFace model ID for automatic speech recognition.
   * Default: 'Xenova/whisper-tiny.en' — fast, English-only.
   * For multilingual support: 'Xenova/whisper-base'
   */
  model?: string;
}

// ─── Persona ──────────────────────────────────────────────────────────────────

/**
 * Describes how the agent's system prompt is assembled.
 *
 * Files listed in contextFiles and memoryFiles are read from workspaceDir
 * at session creation time.
 */
export interface PersonaConfig {
  /**
   * Base system prompt text injected first.
   * May be a literal string or a path relative to workspaceDir (detected by
   * file extension .md/.txt — anything ending with those is read from disk).
   */
  basePrompt?: string;

  /**
   * Workspace files to inject into the system prompt, in order.
   * Paths are relative to workspaceDir.
   * e.g. ["AGENTS.md", "SOUL.md", "USER.md", "TOOLS.md"]
   */
  contextFiles: string[];

  /**
   * Memory files to inject.
   * "auto" → ContextBuilder resolves today's and yesterday's daily log files
   *           automatically from memory/YYYY-MM-DD.md pattern.
   * "today" → Only today's daily log (saves ~6K+ tokens vs auto).
   * string[] → explicit list of paths relative to workspaceDir.
   */
  memoryFiles: 'auto' | 'today' | string[];

  /**
   * Whether to inject MEMORY.md (long-term curated memory).
   * Should only be true for main sessions (not sub-agents).
   */
  longTermMemory: boolean;

  /**
   * Related sessions whose recent messages are injected into the volatile
   * system prompt tier. Only user/assistant text is included (no tool calls).
   */
  relatedSessions?: RelatedSessionConfig[];
}

export interface RelatedSessionConfig {
  /** Session key to pull messages from (e.g. "main:telegram:-1001234567890") */
  sessionKey: string;
  /** Human-readable label (e.g. "Trio group chat") */
  label: string;
  /** Number of recent text messages to include (default: 10) */
  lastN?: number;
}

// ─── Channel Config ───────────────────────────────────────────────────────────

/**
 * Base config shared by all channel types. Extended by channel-specific fields.
 * The [key: string]: unknown index allows channel-specific extras (token, port, etc.)
 * without a discriminated union explosion.
 */
export interface ChannelConfig {
  type: 'telegram' | 'browser' | 'shortwave' | 'mesh-hub' | 'mesh-spoke';
  enabled: boolean;
  [key: string]: unknown;
}

// ─── Provider Config ──────────────────────────────────────────────────────────

export interface ProviderConfig {
  /** Unique identifier referenced by aliases, e.g. "anthropic", "nvidia" */
  id: string;
  type: 'anthropic' | 'openai-compat';
  apiKey: string;
  /** Required for openai-compat providers (xAI, NVIDIA NIM, Ollama, etc.) */
  baseUrl?: string;
  /** The provider's default model ID when no alias is specified */
  defaultModel?: string;
}

// ─── AgentConfig ──────────────────────────────────────────────────────────────

/**
 * Full agent configuration. Loaded from eta.json (or path arg).
 *
 * Required fields: id, model, contextWindow, workspaceDir, sessionsDir,
 *                  providers, channels.
 *
 * Optional fields have sensible defaults applied in boot.ts.
 */
export interface AgentConfig {
  /** Stable agent identifier, e.g. "spiral" */
  id: string;

  /** Display name shown in context / BotFather description */
  name: string;

  /** Primary model identifier (alias or full model ID) */
  model: string;

  /** Fallback models tried in order if primary fails */
  fallbacks?: string[];

  /** Context window size in tokens for the primary model */
  contextWindow: number;

  /**
   * Soft threshold fraction (0–1) at which session compaction triggers.
   * Default: 0.8
   */
  compactionThreshold: number;

  /**
   * Maximum inference loop iterations before giving up.
   * Default: 25
   */
  maxToolIterations: number;

  /** Absolute path to workspace root (markdown memory files) */
  workspaceDir: string;

  /** Absolute path to session storage directory */
  sessionsDir: string;

  /** Persona / system prompt configuration */
  persona: PersonaConfig;

  /** Channel plugin configurations */
  channels: ChannelConfig[];

  /** Provider adapter configurations */
  providers: ProviderConfig[];

  /**
   * Model alias map.
   * Keys are short names ("opus", "kimi"), values are full model IDs.
   * Provider is inferred from the model ID prefix or explicit providerAliases.
   */
  aliases: Record<string, string | { model: string; maxTokens?: number; thinking?: 'adaptive' | 'extended' }>;

  /**
   * Maps alias → provider ID for aliases whose model IDs don't follow
   * the standard prefix conventions (claude-* → anthropic).
   * Optional — most cases are handled by prefix inference.
   */
  providerAliases?: Record<string, string>;

  /** Scheduler configuration (M7). Optional — scheduler is disabled if absent. */
  scheduler?: SchedulerConfig;

  /**
   * Voice transcription configuration (M14).
   * Optional — voice transcription is disabled if absent or if enabled=false.
   */
  voice?: VoiceConfig;

  /**
   * Custom instructions for the context ceiling forced summary.
   * When the inference loop hits the hard token ceiling mid-tool-chain,
   * it forces the model to summarize progress. This string customizes
   * what that summary should capture — your rules for good remembering.
   *
   * The model also gets access to memory tools (memory_write, memory_read,
   * memory_search) during the ceiling turn so it can persist important
   * findings outside the session before compaction rolls them up.
   *
   * If not provided, a sensible default is used.
   */
  compactionInstructions?: string;

  /**
   * Chat relay — bridges bot-to-bot messages over the mesh network.
   * Works around Telegram's restriction that bots cannot see other bots'
   * messages in group chats. See ChatRelayConfig in config-types.ts.
   */
  chatRelay?: import('./config-types.js').ChatRelayConfig[];

  /** Group chat behavior tuning */
  groupChat?: import('./config-types.js').GroupChatConfig;

  /** DM message burst accumulation — prevents split-paste messages from triggering N separate inferences */
  dmBurst?: import('./config-types.js').DmBurstConfig;

  /**
   * IANA timezone for message timestamps (e.g. 'America/New_York').
   * User messages are prefixed with a human-readable timestamp so the model
   * can track temporal context across long-lived sessions.
   * Default: 'America/New_York'
   */
  timezone?: string;

  /**
   * Inference mode presets for session-scoped configuration switching.
   *
   * Each preset bundles model, thinking budget, and maxTokens into a named
   * configuration that can be activated per-session via /mode command or
   * study_start tool.
   *
   * Example:
   * ```
   * modes: {
   *   fast:     { model: 'sonnet', thinking: 0, maxTokens: 4096 },
   *   default:  { model: 'sonnet', thinking: 0, maxTokens: 8192 },
   *   think:    { model: 'sonnet', thinking: 10000, maxTokens: 8192 },
   *   deep:     { model: 'opus', thinking: 16000, maxTokens: 16384 },
   *   research: { model: 'opus', thinking: 32000, maxTokens: 32768 },
   *   max:      { model: 'opus', thinking: 128000, maxTokens: 32768 },
   * }
   * ```
   */
  modes?: Record<string, ModePreset>;

  /**
   * Default mode to use when no override is active.
   * Must be a key in the modes map. Default: 'default'
   */
  defaultMode?: string;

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

// ─── Mode Preset ──────────────────────────────────────────────────────────────

/**
 * A named inference configuration preset.
 * Bundles model, thinking budget, and output token limit.
 */
export interface ModePreset {
  /** Model alias or full model ID */
  model: string;
  /** Thinking budget in tokens. 0 = disabled. Used for extended thinking mode. */
  thinking: number;
  /** Maximum output tokens */
  maxTokens: number;
  /** Effort level for adaptive thinking models. Overrides numeric 'thinking' when set. */
  effort?: import('../providers/types.js').ThinkingEffort;
  /** Per-mode lease override */
  lease?: { type: 'turns'; turns: number };
}
