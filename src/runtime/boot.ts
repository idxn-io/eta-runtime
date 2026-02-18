/**
 * src/runtime/boot.ts
 *
 * Boot sequence — wires all µOrchestrator components together from a JSON config.
 *
 * Usage:
 *   const { bus, runtime, channels, shutdown } = await boot('./uorchestrator.json');
 *
 * Sequence:
 *   1.  Load + validate JSON config
 *   2.  Create EventBus
 *   3.  Create ModelRouter, register providers + aliases
 *   4.  Register `summary-default` alias (cheapest configured model)
 *   5.  Create SessionStore + SessionManager
 *   6.  Create ToolRegistry, register core tools
 *   7.  Create ContextBuilder
 *   8.  Create AgentRuntime, subscribe to MessageReceivedEvent
 *   9.  Create channel plugins (from config.channels)
 *   10. Start all enabled channels
 *   11. Telegram: call setMyCommands + setMyDescription via BotFather API
 *   12. Log boot summary
 *
 * Config file: plain JSON (not JSON5) — read with fs.readFileSync + JSON.parse.
 * Required fields: id, model, contextWindow, workspaceDir, sessionsDir,
 *                  providers, channels.
 *
 * Design:
 * - No singletons — all components instantiated here and returned
 * - shutdown() stops channels, flushes (sessions are already append-on-write)
 * - Telegram BotFather setup is best-effort: failure is warned, not fatal
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { EventBus } from '../core/event-bus.js';
import { ModelRouter, AnthropicProvider, OpenAICompatProvider } from '../providers/index.js';
import { SessionStore, SessionManager, TokenEstimator } from '../sessions/index.js';
import { ToolRegistry, registerCoreTools } from '../tools/index.js';
import {
  BrowserChannelPlugin,
  TelegramChannelPlugin,
} from '../channels/index.js';
import type { ChannelPlugin } from '../channels/index.js';
import { AgentRuntime } from './agent-runtime.js';
import { ContextBuilder } from './context-builder.js';
import type { AgentConfig, ChannelConfig } from './types.js';

// ─── Boot Result ──────────────────────────────────────────────────────────────

export interface BootResult {
  bus: EventBus;
  runtime: AgentRuntime;
  channels: ChannelPlugin[];
  shutdown: () => Promise<void>;
}

// ─── boot() ───────────────────────────────────────────────────────────────────

/**
 * Boot the agent from a config file path.
 *
 * @param configPath  Absolute or relative path to uorchestrator.json
 */
export async function boot(configPath: string): Promise<BootResult> {
  const absConfigPath = path.resolve(configPath);

  // ── 1. Load and validate config ──────────────────────────────────────────
  const config = loadConfig(absConfigPath);

  console.log(`[boot] starting agent '${config.id}' (${config.name ?? config.id})`);
  console.log(`[boot] model=${config.model} contextWindow=${config.contextWindow}`);

  // ── 2. Create EventBus ───────────────────────────────────────────────────
  const bus = new EventBus();

  // ── 3. Create ModelRouter + providers ────────────────────────────────────
  const modelRouter = new ModelRouter();

  for (const providerConfig of config.providers) {
    if (providerConfig.type === 'anthropic') {
      // AnthropicProvider.id is hardcoded to 'anthropic'
      const provider = new AnthropicProvider(providerConfig.apiKey);
      modelRouter.registerProvider(provider);
    } else if (providerConfig.type === 'openai-compat') {
      const provider = new OpenAICompatProvider({
        apiKey: providerConfig.apiKey,
        baseUrl: providerConfig.baseUrl,
        defaultModel: providerConfig.defaultModel,
        // providerId defaults to 'openai-compat' but can be overridden
        providerId: providerConfig.id,
      });
      modelRouter.registerProvider(provider);
    } else {
      console.warn(`[boot] unknown provider type: ${(providerConfig as { type: string }).type} — skipping`);
    }
  }

  // ── 4. Register aliases ───────────────────────────────────────────────────
  for (const [alias, modelId] of Object.entries(config.aliases ?? {})) {
    const providerId = config.providerAliases?.[alias];
    modelRouter.registerAlias(alias, modelId, providerId);
  }

  // Register summary-default → first configured provider's default model
  const summaryModel = resolveSummaryModel(config);
  if (summaryModel) {
    modelRouter.registerAlias('summary-default', summaryModel.modelId, summaryModel.providerId);
    console.log(`[boot] summary-default → ${summaryModel.modelId} (${summaryModel.providerId})`);
  }

  // Register fallback chains from config.fallbacks
  if (config.fallbacks && config.fallbacks.length > 0) {
    modelRouter.setFallbacks(config.model, config.fallbacks);
  }

  // ── 5. Session store + manager ────────────────────────────────────────────
  const sessionsDir = path.resolve(config.sessionsDir);
  fs.mkdirSync(sessionsDir, { recursive: true });

  const sessionStore = new SessionStore({ sessionsDir });
  const tokenEstimator = new TokenEstimator();
  const sessionConfig = {
    contextWindow: config.contextWindow,
    softThreshold: config.compactionThreshold,
    hardThreshold: Math.min(config.compactionThreshold + 0.1, 0.95),
  };
  const sessionManager = new SessionManager(sessionStore, tokenEstimator, bus, sessionConfig);

  // ── 6. Tool registry ──────────────────────────────────────────────────────
  const toolRegistry = new ToolRegistry();
  registerCoreTools(toolRegistry);
  console.log(`[boot] registered ${toolRegistry.list().length} core tools`);

  // ── 7. Context builder ────────────────────────────────────────────────────
  const workspaceDir = path.resolve(config.workspaceDir);
  fs.mkdirSync(workspaceDir, { recursive: true });
  const contextBuilder = new ContextBuilder({ ...config, workspaceDir });

  // ── 8. Agent runtime ──────────────────────────────────────────────────────
  const runtime = new AgentRuntime(
    { ...config, workspaceDir },
    bus,
    sessionManager,
    modelRouter,
    toolRegistry,
    contextBuilder,
  );
  runtime.subscribe();
  console.log('[boot] agent runtime subscribed to MessageReceivedEvent');

  // ── 9–10. Create + start channel plugins ──────────────────────────────────
  const enabledChannelConfigs = config.channels.filter((c) => c.enabled);
  const channels: ChannelPlugin[] = [];

  for (const channelConfig of enabledChannelConfigs) {
    const plugin = createChannelPlugin(channelConfig);
    if (plugin === null) continue;
    channels.push(plugin);
  }

  // Start all channels
  for (const channel of channels) {
    await channel.start(bus);
    console.log(`[boot] channel '${channel.id}' started`);
  }

  // ── 11. Telegram BotFather setup ──────────────────────────────────────────
  await setupTelegramBot(config, toolRegistry);

  // ── 12. Boot summary ──────────────────────────────────────────────────────
  const channelIds = channels.map((c) => c.id).join(', ') || '(none)';
  console.log(`[boot] agent '${config.id}' ready — channels: ${channelIds}`);
  console.log(`[boot] workspace: ${workspaceDir}`);
  console.log(`[boot] sessions: ${sessionsDir}`);

  // ── Shutdown ──────────────────────────────────────────────────────────────
  const shutdown = async (): Promise<void> => {
    console.log('[boot] shutting down…');
    for (const channel of channels) {
      try {
        await channel.stop();
        console.log(`[boot] channel '${channel.id}' stopped`);
      } catch (err) {
        console.error(`[boot] error stopping channel '${channel.id}':`, err);
      }
    }
    console.log('[boot] shutdown complete');
  };

  return { bus, runtime, channels, shutdown };
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

/**
 * Load and validate agent config from a JSON file.
 * Applies defaults for optional fields.
 * Throws a descriptive Error on any validation failure.
 */
function loadConfig(absPath: string): AgentConfig {
  let raw: string;
  try {
    raw = fs.readFileSync(absPath, 'utf-8');
  } catch (err) {
    throw new Error(`[boot] cannot read config file '${absPath}': ${String(err)}`);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new Error(`[boot] config file '${absPath}' is not valid JSON: ${String(err)}`);
  }

  const obj = parsed as Record<string, unknown>;

  // Validate required fields
  const required = ['id', 'model', 'contextWindow', 'workspaceDir', 'sessionsDir', 'providers', 'channels'];
  for (const field of required) {
    if (obj[field] === undefined || obj[field] === null) {
      throw new Error(`[boot] config missing required field: '${field}'`);
    }
  }

  if (!Array.isArray(obj['providers']) || (obj['providers'] as unknown[]).length === 0) {
    throw new Error("[boot] config.providers must be a non-empty array");
  }

  if (!Array.isArray(obj['channels'])) {
    throw new Error("[boot] config.channels must be an array");
  }

  // Apply defaults
  const config: AgentConfig = {
    id: obj['id'] as string,
    name: (obj['name'] as string | undefined) ?? (obj['id'] as string),
    model: obj['model'] as string,
    fallbacks: (obj['fallbacks'] as string[] | undefined) ?? [],
    contextWindow: obj['contextWindow'] as number,
    compactionThreshold: (obj['compactionThreshold'] as number | undefined) ?? 0.8,
    maxToolIterations: (obj['maxToolIterations'] as number | undefined) ?? 25,
    workspaceDir: obj['workspaceDir'] as string,
    sessionsDir: obj['sessionsDir'] as string,
    persona: applyPersonaDefaults((obj['persona'] as Partial<AgentConfig['persona']> | undefined) ?? {}),
    channels: obj['channels'] as ChannelConfig[],
    providers: obj['providers'] as AgentConfig['providers'],
    aliases: (obj['aliases'] as Record<string, string> | undefined) ?? {},
    providerAliases: (obj['providerAliases'] as Record<string, string> | undefined) ?? {},
  };

  return config;
}

function applyPersonaDefaults(persona: Partial<AgentConfig['persona']>): AgentConfig['persona'] {
  return {
    basePrompt: persona.basePrompt,
    contextFiles: persona.contextFiles ?? ['AGENTS.md', 'TOOLS.md'],
    memoryFiles: persona.memoryFiles ?? 'auto',
    longTermMemory: persona.longTermMemory ?? true,
  };
}

/**
 * Resolve the model to use for summary-default alias.
 * Strategy: use the first provider's defaultModel, or the agent's primary model.
 */
function resolveSummaryModel(
  config: AgentConfig,
): { modelId: string; providerId: string } | null {
  for (const p of config.providers) {
    if (p.defaultModel) {
      return { modelId: p.defaultModel, providerId: p.id };
    }
  }

  // Fall back to the agent's primary model (resolved via alias if needed)
  const firstProvider = config.providers[0];
  if (!firstProvider) return null;

  // If model is an alias, look it up
  const aliasedModel = config.aliases[config.model];
  const modelId = aliasedModel ?? config.model;

  return { modelId, providerId: firstProvider.id };
}

/**
 * Create a channel plugin from a ChannelConfig.
 * Returns null and logs a warning for unknown channel types.
 */
function createChannelPlugin(channelConfig: ChannelConfig): ChannelPlugin | null {
  switch (channelConfig.type) {
    case 'telegram': {
      const token = channelConfig['token'] as string | undefined;
      if (!token) {
        console.warn('[boot] telegram channel missing token — skipping');
        return null;
      }
      const allowlist = (channelConfig['allowlist'] as number[] | undefined) ?? [];
      const streamDebounceMs = channelConfig['streamDebounceMs'] as number | undefined;
      return new TelegramChannelPlugin({ token, allowlist, streamDebounceMs });
    }

    case 'browser': {
      const token = (channelConfig['token'] as string | undefined) ?? 'openclaw';
      const port = (channelConfig['port'] as number | undefined) ?? 3737;
      return new BrowserChannelPlugin({ token, port });
    }

    default: {
      console.warn(`[boot] unknown channel type '${(channelConfig as ChannelConfig).type}' — skipping`);
      return null;
    }
  }
}

/**
 * Call Telegram's BotFather API to register bot commands and description.
 *
 * Commands registered (subset that make sense as slash commands):
 *   /status → session_status
 *   /help   → show available tools
 *
 * Failure is non-fatal — we log a warning and continue.
 */
async function setupTelegramBot(config: AgentConfig, toolRegistry: ToolRegistry): Promise<void> {
  const telegramConfig = config.channels.find((c) => c.type === 'telegram' && c.enabled);
  if (!telegramConfig) return;

  const token = telegramConfig['token'] as string | undefined;
  if (!token) return;

  try {
    // Use grammY's Bot API class directly — no polling, just API calls
    const { Bot } = await import('grammy');
    const bot = new Bot(token);

    // Build commands from registered tools — only those with slash-command intent
    const commands = buildBotCommands(toolRegistry);

    await bot.api.setMyCommands(commands);

    const description = `${config.name ?? config.id} — µOrchestrator agent. Use /status for session info.`;
    await bot.api.setMyDescription(description);

    console.log(`[boot] telegram BotFather: registered ${commands.length} commands`);
  } catch (err) {
    console.warn('[boot] telegram BotFather setup failed (non-fatal):', String(err));
  }
}

/**
 * Build the list of BotFather commands from the tool registry.
 * Maps a curated subset of tools to /commands:
 *   session_status → /status
 */
function buildBotCommands(
  toolRegistry: ToolRegistry,
): Array<{ command: string; description: string }> {
  const commandMap: Record<string, string> = {
    session_status: 'status',
    exec: 'exec',
    read: 'read',
    web_search: 'search',
  };

  const commands: Array<{ command: string; description: string }> = [];

  for (const tool of toolRegistry.list()) {
    const command = commandMap[tool.name];
    if (command) {
      commands.push({
        command,
        // Telegram requires descriptions ≤ 256 chars
        description: tool.description.slice(0, 256),
      });
    }
  }

  // Always include /help if not already there
  if (!commands.some((c) => c.command === 'help')) {
    commands.push({ command: 'help', description: 'Show available commands and tools' });
  }

  return commands;
}
