/**
 * src/runtime/boot.ts
 *
 * Boot sequence — wires all Eta components together from a JSON config.
 *
 * Usage:
 *   const { bus, runtime, channels, scheduler, shutdown } = await boot('./eta.json');
 *
 * Sequence:
 *   1.  Load + validate JSON config
 *   2.  Create EventBus
 *   3.  Create ModelRouter, register providers + aliases
 *   4.  Register `summary-default` alias (cheapest configured model)
 *   5.  Create SessionStore + SessionManager
 *   6.  Create ToolRegistry, register core tools
 *   7.  Create ContextBuilder
 *   7b. Create EmbeddingProvider, VectorStore, MemoryIndexer; register memory tools;
 *       fire-and-forget indexAll()
 *   8.  Create Scheduler (if config.scheduler present), register cron tools
 *   9.  Create AgentRuntime, subscribe to MessageReceivedEvent
 *   10. Create channel plugins (from config.channels)
 *   11. Start all enabled channels
 *   12. Start scheduler, auto-create heartbeat job
 *   13. Telegram: call setMyCommands + setMyDescription via BotFather API
 *   14. Log boot summary
 *
 * Config file: plain JSON (not JSON5) — read with fs.readFileSync + JSON.parse.
 * Required fields: id, model, contextWindow, workspaceDir, sessionsDir,
 *                  providers, channels.
 * Optional: scheduler (see SchedulerConfig in scheduler/types.ts)
 *
 * Design:
 * - No singletons — all components instantiated here and returned
 * - shutdown() stops channels + scheduler, flushes (sessions are already append-on-write)
 * - Telegram BotFather setup is best-effort: failure is warned, not fatal
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { EventBus } from '../core/event-bus.js';
import { MessageReceivedEvent, MessageSendEvent, InferenceChunkEvent } from '../core/event-types.js';
import { MeshMessageEvent } from '../channels/mesh/events.js';
import type { RecoveryInfo } from '../watchdog/types.js';
import { ModelRouter, AnthropicProvider, OpenAICompatProvider } from '../providers/index.js';
import { SessionStore, SessionManager, TokenEstimator, SessionStateStore, SessionOverrideManager } from '../sessions/index.js';
import { ToolRegistry, registerCoreTools, createMessageTool, createImageTool, createThinkingTool } from '../tools/index.js';
import {
  BrowserChannelPlugin,
  TelegramChannelPlugin,
  ShortwaveChannelPlugin,
  MeshHubPlugin,
  MeshSpokePlugin,
  ChannelManager,
  createMeshTools,
  createChannelTools,
  createServiceHandlers,
} from '../channels/index.js';
import type { ChannelPlugin, MeshActions } from '../channels/index.js';
import type { ChannelActions } from '../channels/types.js';
import { AgentRuntime } from './agent-runtime.js';
import { CommandRouter } from './command-router.js';
import { ContextBuilder } from './context-builder.js';
import type { AgentConfig, ChannelConfig } from './types.js';
import type { MeshSpokeChannelConfig, ChatRelayConfig } from './config-types.js';
import { VoiceTranscriber, WhisperServiceClient } from '../voice/index.js';
import { JobStore, Scheduler, createCronTools } from '../scheduler/index.js';
import type { CronJobDefinition, SchedulerConfig } from '../scheduler/index.js';
import { ModuleLoader, createModuleTools } from '../modules/index.js';
import { TaskRegistry } from '../channels/mesh/task-registry.js';
import { EmbeddingProvider, VectorStore, MemoryIndexer, createMemoryTools, MemoryServiceClient, createMemoryToolsWithService } from '../memory/index.js';
import { SubAgentManager, createSubAgentTools } from '../subagents/index.js';
import type { EtaConfig } from './config-types.js';
import { killAllForSession } from '../tools/core/exec.js';

// ─── Boot Result ──────────────────────────────────────────────────────────────

export interface BootResult {
  bus: EventBus;
  runtime: AgentRuntime;
  channels: ChannelPlugin[];
  channelManager: ChannelManager;
  scheduler: Scheduler | null;
  moduleLoader: ModuleLoader;
  subAgentManager: SubAgentManager;
  executor: import('../operations/index.js').OperationExecutor;
  shutdown: (reason?: string, wake?: string) => Promise<void>;
}

// ─── boot() ───────────────────────────────────────────────────────────────────

/**
 * Boot the agent from a config object or a config file path.
 *
 * Two entry points:
 *   boot(config: EtaConfig) — JS/TS entry point (eta.js calls this directly)
 *   boot(configPath: string) — legacy JSON entry point (main.ts loads a file)
 *
 * The JS entry point is preferred: it's type-safe, supports env vars,
 * and eliminates the JSON parsing/validation layer entirely.
 */
export async function boot(configOrPath: string | EtaConfig): Promise<BootResult> {
  let config: AgentConfig;

  if (typeof configOrPath === 'string') {
    // Legacy: load from JSON file
    const absConfigPath = path.resolve(configOrPath);
    config = loadConfig(absConfigPath);
  } else {
    // New: convert EtaConfig to AgentConfig
    config = etaConfigToAgentConfig(configOrPath);
  }

  console.log(`[boot] starting agent '${config.id}' (${config.name ?? config.id})`);
  console.log(`[boot] model=${config.model} contextWindow=${config.contextWindow}`);

  // ── 2. Create EventBus ───────────────────────────────────────────────────
  const bus = new EventBus();

  // ── 2b. Session Override Manager ──────────────────────────────────────────
  //   Manages per-session config overrides (model, thinking, maxTokens) with
  //   lease-based decay. Created early so it's available for command router
  //   and runtime integration.
  const overrideManager = new SessionOverrideManager(bus, config.defaultLease);
  console.log('[boot] session override manager ready');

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
  for (const [alias, value] of Object.entries(config.aliases ?? {})) {
    const providerId = config.providerAliases?.[alias];
    if (typeof value === 'string') {
      modelRouter.registerAlias(alias, value, providerId);
    } else {
      // Extended format: { model, maxTokens?, thinking? }
      modelRouter.registerAlias(alias, value.model, providerId, value.maxTokens, value.thinking);
    }
  }

  // Register summary-default → first configured provider's default model
  // Skip if explicitly defined in aliases config (user knows what they want)
  if (!config.aliases?.['summary-default']) {
    const summaryModel = resolveSummaryModel(config);
    if (summaryModel) {
      modelRouter.registerAlias('summary-default', summaryModel.modelId, summaryModel.providerId);
      console.log(`[boot] summary-default → ${summaryModel.modelId} (${summaryModel.providerId})`);
    }
  } else {
    console.log(`[boot] summary-default explicitly configured in aliases`);
  }

  // Register fallback chains from config.fallbacks
  if (config.fallbacks && config.fallbacks.length > 0) {
    modelRouter.setFallbacks(config.model, config.fallbacks);
  }

  // ── 5. Session store + manager ────────────────────────────────────────────
  const sessionsDir = path.resolve(config.sessionsDir);
  fs.mkdirSync(sessionsDir, { recursive: true });

  // Truncate the module-load-journal on every clean boot so the watchdog only
  // sees module loads from THIS boot cycle (not stale entries from prior runs).
  try {
    fs.writeFileSync(path.join(sessionsDir, '.module-load-journal'), '');
  } catch { /* non-fatal — watchdog handles absent journal gracefully */ }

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
  registerCoreTools(toolRegistry, config.id ?? config.name ?? 'unknown');
  console.log(`[boot] registered ${toolRegistry.list().length} core tools`);

  // ── 6a. Session tools (canonical log search) ─────────────────────────────
  const { createSessionTools } = await import('../sessions/index.js');
  const sessionTools = createSessionTools(sessionStore);
  for (const tool of sessionTools) {
    toolRegistry.register(tool);
  }
  console.log(`[boot] registered ${sessionTools.length} session tools`);

  // ── 6b. Module loader + module tools ──────────────────────────────────────
  const modulesDir = path.join(sessionsDir, 'modules');
  const moduleJournalPath = path.join(sessionsDir, '.module-load-journal');
  const moduleManifestPath = path.join(modulesDir, 'manifest.json');
  fs.mkdirSync(modulesDir, { recursive: true });

  // Task registry for cross-runtime dispatch — shared between mesh and modules
  const taskRegistry = new TaskRegistry();

  // Constrained inference wrapper for modules — translates ModuleInferenceRequest
  // to full InferenceRequest, strips runtime internals from the result.
  const moduleInferFn: import('../modules/loader.js').ModuleInferFn = async (request) => {
    const result = await modelRouter.route({
      model: request.model,
      messages: request.messages.map((m) => ({
        role: m.role as 'user' | 'assistant' | 'system',
        content: m.content,
      })),
      systemPrompt: request.systemPrompt,
      maxTokens: request.maxTokens ?? 4096,
      temperature: request.temperature,
    });
    return {
      content: result.content,
      model: result.model,
      usage: {
        inputTokens: result.usage.inputTokens,
        outputTokens: result.usage.outputTokens,
      },
    };
  };

  const moduleLoader = new ModuleLoader(
    modulesDir,
    bus,
    toolRegistry,
    sessionManager,
    moduleJournalPath,
    moduleManifestPath,
    taskRegistry,
    moduleInferFn,
  );

  // Register module management tools so the agent can write/load/unload modules
  const moduleTools = createModuleTools(moduleLoader, modulesDir, moduleManifestPath);
  for (const tool of moduleTools) {
    toolRegistry.register(tool);
  }
  console.log(`[boot] registered ${moduleTools.length} module tools`);

  // Restore previously-active modules from manifest (best-effort — failures quarantine, never crash boot)
  await moduleLoader.loadFromManifest();
  const loadedModules = moduleLoader.list();
  if (loadedModules.length > 0) {
    console.log(`[boot] restored ${loadedModules.length} module(s) from manifest`);
  }

  // ── 7. Context builder ────────────────────────────────────────────────────
  const workspaceDir = path.resolve(config.workspaceDir);
  fs.mkdirSync(workspaceDir, { recursive: true });
  const contextBuilder = new ContextBuilder({ ...config, workspaceDir });
  
  // Wire model router for fallback state surfacing in system prompt
  contextBuilder.setModelRouter(modelRouter);

  // ── 7b. Sub-agent manager ─────────────────────────────────────────────
  //   Needs bus, sessions, contextBuilder, agentConfig.
  //   Created before memory tools so sub-agent tools are registered early.
  //   Executor is late-bound via setExecutor() after it's created (step 7e).
  const subAgentManager = new SubAgentManager(
    bus,
    sessionManager,
    contextBuilder,
    { ...config, workspaceDir },
    (channelId: string) => null, // TODO: implement channel actions lookup
  );

  const subAgentTools = createSubAgentTools(subAgentManager, sessionManager);
  for (const tool of subAgentTools) {
    toolRegistry.register(tool);
  }
  console.log('[boot] sub-agent manager ready');
  console.log(`[boot] registered ${subAgentTools.length} sub-agent tools`);

  // ── 7c. Memory subsystem ─────────────────────────────────────────────────
  //   Uses the out-of-process memory service (eta-memory.service) for search
  //   and indexing. No ONNX in-process — eliminates the 680MB/reindex leak.
  //
  //   Falls back to in-process ONNX if the service is unavailable (e.g. first
  //   boot before the service is set up). The fallback path disposes the ONNX
  //   worker after initial indexing to limit memory growth.
  const memoryClient = new MemoryServiceClient();
  const serviceAvailable = await memoryClient.isAvailable();

  let memoryTools: ReturnType<typeof createMemoryToolsWithService>;

  if (serviceAvailable) {
    // Preferred path: out-of-process service handles all embedding + search
    memoryTools = createMemoryToolsWithService(memoryClient);
    console.log('[boot] memory service connected (out-of-process, no ONNX in runtime)');
  } else {
    // Fallback: in-process ONNX (legacy path — will be removed)
    console.warn('[boot] memory service unavailable — falling back to in-process ONNX');
    const embeddingProvider = new EmbeddingProvider();
    const vectorStore = new VectorStore();
    const memoryIndexer = new MemoryIndexer(workspaceDir, embeddingProvider, vectorStore);
    memoryTools = createMemoryTools(embeddingProvider, vectorStore, memoryIndexer);

    // Fire-and-forget: index all memory files in the background
    memoryIndexer.indexAll().then(({ files, chunks }) => {
      console.log(`[boot] memory indexed (in-process): ${files} files, ${chunks} chunks`);
      embeddingProvider.dispose();
      console.log('[boot] embedding worker disposed (ONNX memory reclaimed)');
    }).catch((err) => {
      console.warn('[boot] memory indexing failed (non-fatal):', String(err));
    });
  }

  for (const tool of memoryTools) {
    toolRegistry.register(tool);
  }
  console.log(`[boot] registered ${memoryTools.length} memory tools`);

  // ── 7d. Skills loader ────────────────────────────────────────────────────
  const skillsDir = path.join(path.dirname(config.sessionsDir), 'skills');
  fs.mkdirSync(skillsDir, { recursive: true });

  const { SkillLoader, createSkillTools } = await import('../skills/index.js');
  const skillLoader = new SkillLoader(skillsDir);

  // Wire sub-agent manager for LLM security reviews (Stage 2)
  skillLoader.setSubAgentManager(subAgentManager);

  await skillLoader.loadAll(toolRegistry);

  // Wire skill loader into context builder for SKILL.md injection
  contextBuilder.setSkillLoader(skillLoader);

  // Register skill management tools
  const skillTools = createSkillTools(skillLoader);
  for (const tool of skillTools) {
    toolRegistry.register(tool);
  }
  console.log(`[boot] skills: ${skillLoader.listInstalled().filter(s => s.status === 'active').length} active, ${skillTools.length} management tools registered`);

  // ── 7e. Operation Executor ───────────────────────────────────────────────
  //   Unified inference management layer. Every inference request flows through
  //   the executor: channel messages, scheduled jobs, sub-agent turns, mesh tasks.
  //   The executor handles: session setup, tiered system prompts, compaction,
  //   repair, context ceiling, inference loop dispatch, and result delivery.
  //   Created before the scheduler so scheduled jobs can submit operations.
  const { OperationExecutor } = await import('../operations/index.js');
  const executor = new OperationExecutor(
    sessionManager,
    contextBuilder,
    modelRouter,
    toolRegistry,
    bus,
    {
      agentId: config.id ?? config.name ?? 'unknown',
      model: config.model,
      workspaceDir,
      maxToolIterations: config.maxToolIterations ?? 25,
      contextWindow: config.contextWindow,
      compactionThreshold: config.compactionThreshold ?? 0.75,
      compactionInstructions: config.compactionInstructions,
      maxConcurrent: 4,
      timezone: config.timezone,
    },
  );
  console.log('[boot] operation executor ready');

  // Wire override manager to executor for session-scoped config switching
  executor.setOverrideManager(overrideManager);

  // Late-bind executor to SubAgentManager (created at step 7b before executor existed)
  subAgentManager.setExecutor(executor);

  // Late-bind executor to ModuleLoader (created at step 7d before executor existed)
  moduleLoader.setExecutor(executor);

  // ── 8. Scheduler (optional) ───────────────────────────────────────────────
  let scheduler: Scheduler | null = null;
  let jobStore: JobStore | null = null;

  if (config.scheduler) {
    const schedulerConfig = config.scheduler;
    const schedulerDir = path.resolve(schedulerConfig.schedulerDir);
    fs.mkdirSync(schedulerDir, { recursive: true });

    jobStore = new JobStore(schedulerDir);

    scheduler = new Scheduler(
      jobStore,
      bus,
      sessionManager,
      contextBuilder,
      { ...config, workspaceDir },
      schedulerConfig,
      executor,
    );

    // Register cron tools — agent can now manage its own schedule
    const cronTools = createCronTools(jobStore, scheduler);
    for (const tool of cronTools) {
      toolRegistry.register(tool);
    }

    console.log(`[boot] scheduler enabled — dir: ${schedulerDir}`);
    console.log(`[boot] registered ${cronTools.length} cron tools`);
  }

  // ── 9. Voice transcriber (optional, M14) ─────────────────────────────────
  //   Uses the out-of-process whisper service (eta-whisper.service) for
  //   transcription. No ONNX in-process — eliminates the 4GB+ native memory
  //   leak that caused OOM kills on first voice message.
  //
  //   Falls back to in-process ONNX Whisper if the service is unavailable.
  let voiceTranscriber: { transcribe(audio: Buffer): Promise<string> } | undefined;
  if (config.voice?.enabled) {
    const whisperClient = new WhisperServiceClient();
    const whisperAvailable = await whisperClient.isAvailable();

    if (whisperAvailable) {
      voiceTranscriber = whisperClient;
      console.log('[boot] voice transcription enabled (out-of-process whisper service)');
    } else {
      console.warn('[boot] whisper service unavailable — falling back to in-process ONNX');
      voiceTranscriber = new VoiceTranscriber(config.voice.model);
      console.log(`[boot] voice transcription enabled (in-process) — model: ${config.voice.model ?? 'Xenova/whisper-tiny.en'}`);
    }
  }

  // ── 9b. Session state store (shared across runtime + channel plugins) ───────
  const groupKeys = config.chatRelay?.map(r => r.sessionKey) ?? [];
  const sessionState = new SessionStateStore(groupKeys);

  // ── 10. Agent runtime ──────────────────────────────────────────────────────
  const runtime = new AgentRuntime(
    { ...config, workspaceDir },
    bus,
    sessionManager,
    executor,
    contextBuilder,
    voiceTranscriber,
    sessionState,
  );
  runtime.subscribe();

  // ── 10b. Command router (slash commands bypass inference) ──────────────────
  const commandRouter = new CommandRouter(config, bus, sessionManager, toolRegistry);
  // Command router needs a Map-like interface for cancellation checks.
  // Create a proxy that delegates to SessionStateStore.
  const cancellationProxy = new Proxy(new Map<string, { cancelled: boolean }>(), {
    get(target, prop) {
      if (prop === 'get') {
        return (key: string) => runtime.sessionState.get(key).inference?.cancellationToken;
      }
      if (prop === 'has') {
        return (key: string) => runtime.sessionState.isInFlight(key);
      }
      return Reflect.get(target, prop);
    },
  });
  commandRouter.setCancellationMap(cancellationProxy);
  commandRouter.setCancelInference((key) => runtime.cancelInference(key));
  commandRouter.setKillExecProcesses(killAllForSession);
  commandRouter.setOverrideManager(overrideManager);
  commandRouter.setSessionState(runtime.sessionState);
  runtime.setCommandRouter(commandRouter);
  runtime.setOverrideManager(overrideManager);
  console.log('[boot] agent runtime + command router ready');

  // ── Recovery check — surface watchdog recovery info on next user turn ────
  processRecoveryFile(sessionsDir, sessionManager, config);

  // ── 10–11. Channel manager — create, start, and manage channel lifecycles ──
  const channelActionsMap = new Map<string, ChannelActions>();
  // Wrap the factory to inject sessionState into Telegram plugins
  const pluginFactory = (channelConfig: ChannelConfig) =>
    createChannelPlugin(channelConfig, sessionState);
  const channelManager = new ChannelManager(
    bus,
    channelActionsMap,
    pluginFactory as (config: { type: string; enabled?: boolean; [key: string]: unknown }) => ChannelPlugin | null,
    ['telegram'], // primary channels — failure is fatal
  );

  const channels = await channelManager.startAll(config.channels);

  // Register channel lifecycle tools — agent can restart failed channels
  const channelTools = createChannelTools(channelManager);
  for (const tool of channelTools) {
    toolRegistry.register(tool);
  }
  console.log(`[boot] registered ${channelTools.length} channel tools`);

  // ── 11b. Register message tool with channel actions ───────────────────────
  // The channelActionsMap is mutated in place by ChannelManager — the message
  // tool captures it by reference, so channel restarts are immediately visible.
  const messageTool = createMessageTool(
    (channelId: string) => channelActionsMap.get(channelId) ?? null,
  );
  toolRegistry.register(messageTool);
  console.log('[boot] registered message tool');

  // ── 11c. Register image tool with model router ────────────────────────────
  // The image tool makes one-shot inference calls with vision-capable models.
  const imageTool = createImageTool(modelRouter, config.model);
  toolRegistry.register(imageTool);
  console.log('[boot] registered image tool');

  // ── 11c2. Register thinking tool — semantic handle on adaptive effort ─────
  // Only meaningful for aliases declared with `thinking: 'adaptive'`; the tool
  // rejects requests against non-adaptive models with a helpful error.
  const thinkingTool = createThinkingTool({
    overrideManager,
    config: { ...config, workspaceDir },
    bus,
    workspaceDir,
  });
  toolRegistry.register(thinkingTool);
  console.log('[boot] registered thinking tool');

  // ── 11d. Register mesh tools if a mesh channel is active ──────────────────
  const meshChannel = channels.find(
    (c) => c instanceof MeshHubPlugin || c instanceof MeshSpokePlugin,
  );
  if (meshChannel) {
    const getMeshActions = (): MeshActions | null => {
      if (meshChannel instanceof MeshHubPlugin) return meshChannel.meshActions;
      if (meshChannel instanceof MeshSpokePlugin) return meshChannel.meshActions;
      return null;
    };
    const meshTools = createMeshTools(getMeshActions);
    for (const tool of meshTools) {
      toolRegistry.register(tool);
    }
    console.log(`[boot] registered ${meshTools.length} mesh tools`);

    // Wire up task handler for spoke instances
    if (meshChannel instanceof MeshSpokePlugin) {
      // Build service handlers from spoke config
      const spokeConfig = config.channels?.find(
        (c) => c.type === 'mesh-spoke',
      ) as MeshSpokeChannelConfig | undefined;
      const serviceHandlers = spokeConfig?.services
        ? createServiceHandlers(spokeConfig.services as import('../channels/mesh/types.js').MeshServiceConfig[])
        : [];
      const serviceTaskMap = new Map<string, (typeof serviceHandlers)[0]>();
      for (const handler of serviceHandlers) {
        for (const tt of handler.taskTypes) {
          serviceTaskMap.set(tt, handler);
          // Also register in the TaskRegistry so modules can query what's available
          taskRegistry.registerService(tt, (t, p) => handler.handle(t, p), handler.id);
          console.log(`[boot] service "${handler.id}" registered for task type: ${tt}`);
        }
      }

      meshChannel.setTaskHandler(async (taskType, params) => {
        const startTime = Date.now();

        // Check TaskRegistry first — module handlers take priority over service handlers
        const registration = taskRegistry.resolve(taskType);
        if (registration) {
          return registration.handler(taskType, params);
        }

        if (taskType === 'inference') {
          // Direct inference via ModelRouter
          const messages = (params.messages as Array<{ role: string; content: string }>) ?? [];
          const result = await modelRouter.route({
            model: (params.model as string) ?? config.model,
            messages: messages.map((m) => ({ role: m.role as 'user' | 'assistant' | 'system', content: m.content })),
            systemPrompt: params.systemPrompt as string | undefined,
            maxTokens: (params.maxTokens as number) ?? 4096,
            temperature: params.temperature as number | undefined,
          });
          return {
            result: {
              content: result.content,
              model: result.model,
              usage: result.usage,
              durationMs: Date.now() - startTime,
            },
            durationMs: Date.now() - startTime,
          };
        }

        if (taskType === 'status') {
          const serviceList = serviceHandlers.map((h) => ({
            id: h.id,
            taskTypes: h.taskTypes,
          }));
          return {
            result: {
              peerId: config.id ?? 'spoke',
              model: config.model,
              services: serviceList,
              registeredTasks: taskRegistry.list(),
              uptimeMs: Date.now() - startTime,
            },
            durationMs: Date.now() - startTime,
          };
        }

        throw new Error(`unsupported task type: ${taskType}`);
      });
      console.log(`[boot] mesh spoke task handler wired (${serviceHandlers.length} service handler(s), ${taskRegistry.size} task type(s) in registry)`);
    }
  }

  // ── 11e. Chat relay — bridge bot-to-bot messages over mesh ────────────────
  // Telegram bots can't see each other's messages in group chats (platform
  // limitation). This relay sends outbound group messages over the mesh so
  // other bot instances can inject them as passive context.
  if (config.chatRelay && config.chatRelay.length > 0 && meshChannel) {
    const getMeshActions = (): MeshActions | null => {
      if (meshChannel instanceof MeshHubPlugin) return meshChannel.meshActions;
      if (meshChannel instanceof MeshSpokePlugin) return meshChannel.meshActions;
      return null;
    };

    const relayConfigs = config.chatRelay;
    const botName = config.name ?? config.id ?? 'bot';

    // Outbound: when we send a message to a relayed group, also push it over mesh
    bus.subscribe(MessageSendEvent, (event) => {
      // Only relay telegram messages
      if (event.channel !== 'telegram' && event.channel !== '') return;

      // Don't relay relayed messages (prevent loops)
      if (event.source === 'chat-relay') return;

      // Check if this message's session matches any relay config
      const sessionKey = event.sessionKey ?? '';
      const matchedRelay = relayConfigs.find((r) =>
        sessionKey.includes(r.sessionKey),
      );
      if (!matchedRelay) return;

      const mesh = getMeshActions();
      if (!mesh) return;

      console.log(`[chat-relay] OUTBOUND → [${matchedRelay.peers.join(', ')}] (${event.content.length} chars)`);

      // Relay to each configured peer
      for (const peerId of matchedRelay.peers) {
        void mesh.send({
          type: 'chat.relay',
          to: peerId,
          payload: {
            content: event.content,
            botName: matchedRelay.botName ?? botName,
            sessionKey: matchedRelay.sessionKey,
            userId: event.userId,
            timestamp: Date.now(),
          },
        }).catch((err: unknown) => {
          console.warn(`[chat-relay] failed to relay to ${peerId}:`, err);
        });
      }
    });

    // Typing relay: on first inference chunk for a group session, signal peers
    const typingSent = new Set<string>();
    bus.subscribe(InferenceChunkEvent, (event) => {
      const sessionKey = event.sessionKey ?? '';
      // Only relay for group sessions that have relay configs
      const matchedRelay = relayConfigs.find((r) =>
        sessionKey.includes(r.sessionKey),
      );
      if (!matchedRelay) return;
      // Only send once per inference turn
      if (typingSent.has(sessionKey)) return;
      typingSent.add(sessionKey);

      const mesh = getMeshActions();
      if (!mesh) return;

      console.log(`[chat-relay] typing signal → [${matchedRelay.peers.join(', ')}]`);
      for (const peerId of matchedRelay.peers) {
        void mesh.send({
          type: 'chat.typing',
          to: peerId,
          payload: {
            botName: matchedRelay.botName ?? botName,
            sessionKey: matchedRelay.sessionKey,
            timestamp: Date.now(),
          },
        }).catch(() => {});
      }
    });

    // Clear typing tracking when message is sent (inference turn complete)
    bus.subscribe(MessageSendEvent, (event) => {
      const sessionKey = event.sessionKey ?? '';
      typingSent.delete(sessionKey);
      // Also delete with/without main: prefix
      typingSent.delete(`main:${sessionKey}`);
      typingSent.delete(sessionKey.replace(/^main:/, ''));
    });

    // Inbound: when we receive a relayed message from mesh, inject as passive
    bus.subscribe(MeshMessageEvent, (event) => {
      if (event.meshType !== 'chat.relay') return;

      const payload = event.payload as {
        content?: string;
        botName?: string;
        sessionKey?: string;
        userId?: string;
        timestamp?: number;
      };

      if (!payload.content || !payload.sessionKey) return;

      // Find the matching relay config to verify this is a session we care about
      const matchedRelay = relayConfigs.find((r) =>
        r.sessionKey === payload.sessionKey,
      );
      if (!matchedRelay) return;

      // Build the full session key (add main: prefix if needed)
      const fullSessionKey = payload.sessionKey.startsWith('main:')
        ? payload.sessionKey
        : `main:${payload.sessionKey}`;

      // Check if the relayed message mentions this bot — triggers inference if so
      // Collect all names this bot might be @mentioned by:
      //   config.name (e.g. "My Agent (Eta)"), config.id, relay botUsername, relay botName
      const mentionNames: string[] = [];
      const addName = (n: string | undefined) => {
        if (n && n.length > 0) mentionNames.push(n.toLowerCase());
      };
      addName(config.name);
      addName(config.id);
      for (const rc of relayConfigs) {
        addName(rc.botUsername);
        addName(rc.botName);
      }
      const msgContent = payload.content ?? '';
      const mentionsSelf = mentionNames.some((name) => {
        const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        // Match @name (explicit mention) OR name used as direct address
        // e.g. "@MyAgent", "MyAgent,", "Hey MyAgent", "MyAgent \u2014"
        const atMention = new RegExp('@' + escaped + '(?:\\b|$)', 'i');
        const directAddress = new RegExp('(?:^|\\n|hey |hi )' + escaped + '(?:[,:\\s!?\\u2014]|$)', 'i');
        return atMention.test(msgContent) || directAddress.test(msgContent);
      });

      // Inject as passive (context only) unless this bot is @mentioned
      const received = new MessageReceivedEvent(
        'telegram',
        payload.userId ?? event.fromPeer,
        `[${payload.botName ?? event.fromPeer}] ${payload.content}`,
        undefined,
        undefined,
        'chat-relay',
        fullSessionKey,
      );
      received.passive = !mentionsSelf;

      const mode = mentionsSelf ? 'active (@mentioned)' : 'passive';
      console.log(
        `[chat-relay] relayed message from ${payload.botName ?? event.fromPeer} \u2192 ${fullSessionKey} [${mode}]`,
      );

      void bus.emit(received);
    });

    // Inbound typing: when a peer signals they're typing, abort our inference
    // and wait for their actual message before responding
    bus.subscribe(MeshMessageEvent, (event) => {
      if (event.meshType !== 'chat.typing') return;

      const payload = event.payload as {
        botName?: string;
        sessionKey?: string;
        timestamp?: number;
      };

      if (!payload.sessionKey) return;

      const fullSessionKey = payload.sessionKey.startsWith('main:')
        ? payload.sessionKey
        : `main:${payload.sessionKey}`;

      // If we're in the delay phase (haven't started inference yet), defer.
      // Do NOT abort in-flight inference — if we're already generating a
      // response, let it finish. Aborting mid-inference causes responses to
      // silently disappear, making it look like we're ignoring messages.
      if (sessionState.get(fullSessionKey).groupDelay) {
        // We're in the delay phase — just mark waiting for substance
        // so we wait for their message before starting
        console.log(
          `[chat-relay] typing signal from ${payload.botName ?? event.fromPeer} — deferring inference for ${fullSessionKey}`,
        );
        sessionState.setWaitingForSubstance(fullSessionKey, true);
        sessionState.clearGroupDelay(fullSessionKey);
      }

      // Safety timeout: if substance doesn't arrive within 30s, clear the flag
      // so we don't wait forever (peer may have crashed mid-inference)
      setTimeout(() => {
        if (sessionState.isWaitingForSubstance(fullSessionKey)) {
          console.warn(`[chat-relay] typing timeout for ${fullSessionKey} — clearing waitingForSubstance`);
          sessionState.setWaitingForSubstance(fullSessionKey, false);
        }
      }, 30_000);
    });

    const relayTargets = relayConfigs.map((r) => `${r.sessionKey} → [${r.peers.join(', ')}]`).join('; ');
    console.log(`[boot] chat relay wired: ${relayTargets}`);
  }

  // ── 12. Start scheduler + auto-create heartbeat ───────────────────────────
  if (scheduler !== null && jobStore !== null && config.scheduler) {
    ensureHeartbeatJob(jobStore, config.scheduler, config);
    scheduler.start();
    console.log('[boot] scheduler started');
  }

  // ── 13. Telegram BotFather setup ──────────────────────────────────────────
  await setupTelegramBot(config, toolRegistry);

  // ── 14. Surface channel failures in context builder ────────────────────────
  const channelFailures = channelManager.getFailures();
  if (channelFailures.length > 0) {
    contextBuilder.setChannelFailures(
      channelFailures.map((f) => ({ channelId: f.channelId, error: f.error })),
    );
    console.warn(`[boot] ${channelFailures.length} channel(s) failed — agent will be notified`);
  }

  // ── 15. Boot summary ──────────────────────────────────────────────────────
  const channelIds = channels.map((c) => c.id).join(', ') || '(none)';
  const failedIds = channelFailures.map((f) => f.channelId).join(', ');
  console.log(`[boot] agent '${config.id}' ready — channels: ${channelIds}${failedIds ? ` | failed: ${failedIds}` : ''}`);
  console.log(`[boot] workspace: ${workspaceDir}`);
  console.log(`[boot] sessions: ${sessionsDir}`);
  console.log(`[boot] modules: ${modulesDir} (${moduleLoader.list().length} loaded)`);

  // ── Shutdown ──────────────────────────────────────────────────────────────
  const shutdown = async (reason?: string, wake?: string): Promise<void> => {
    console.log('[boot] shutting down…');

    // Write wake file if a wake message was provided — triggers inference on next boot
    if (wake) {
      try {
        const wakePath = path.join(sessionsDir, '.wake');
        fs.writeFileSync(wakePath, wake, 'utf-8');
        console.log(`[boot] wake file written: "${wake.slice(0, 80)}"`);
      } catch { /* non-fatal */ }
    }

    // Send shutdown notice to the main Telegram session before stopping
    try {
      const tgPlugin = channelManager.getChannel('telegram') as TelegramChannelPlugin | undefined;
      if (tgPlugin?.actions && config.scheduler?.mainSessionKey) {
        const userId = config.scheduler.mainSessionKey.split(':').pop();
        if (userId) {
          const msg = reason
            ? `🔄 Going offline — ${reason}`
            : '🔄 Going offline for restart...';
          await tgPlugin.actions.send(userId, msg);
        }
      }
    } catch {
      // Non-fatal — best effort notification
    }

    // Stop scheduler first (stops new jobs from starting)
    if (scheduler !== null) {
      scheduler.stop();
      console.log('[boot] scheduler stopped');
    }

    // Shutdown executor — reject all pending operations
    executor.shutdown(reason ?? 'runtime shutting down');
    console.log('[boot] operation executor shut down');

    await channelManager.stopAll();

    // Dispose all loaded modules (calls dispose() on each, unsubscribes tracked handlers)
    try {
      await moduleLoader.disposeAll();
      console.log('[boot] module loader disposed');
    } catch (err) {
      console.error('[boot] error disposing module loader:', err);
    }

    clearInterval(healthTimer);
    clearInterval(wdHeartbeatTimer);
    console.log('[boot] shutdown complete');
  };

  // ── 15. Health heartbeat — periodic log + health file for watchdog ────────
  const bootTime = Date.now();
  const healthFilePath = path.join(sessionsDir, '.health.json');
  const watchdogHeartbeatPath = path.join(sessionsDir, '.watchdog-heartbeat');

  /** Write full health snapshot to disk + console log. */
  function writeHealthSnapshot(): void {
    const mem = process.memoryUsage();
    const uptimeMin = Math.floor((Date.now() - bootTime) / 60_000);
    const toMB = (bytes: number) => Math.round(bytes / 1_048_576);
    const snapshot = {
      timestamp: Date.now(),
      pid: process.pid,
      uptimeMinutes: uptimeMin,
      memory: {
        rssMB: toMB(mem.rss),
        heapUsedMB: toMB(mem.heapUsed),
        heapTotalMB: toMB(mem.heapTotal),
        externalMB: toMB(mem.external),
        arrayBuffersMB: toMB(mem.arrayBuffers ?? 0),
      },
    };

    console.log(
      `[health] uptime=${uptimeMin}m pid=${process.pid} ` +
      `rss=${snapshot.memory.rssMB}MB heap=${snapshot.memory.heapUsedMB}MB ` +
      `external=${snapshot.memory.externalMB}MB arrayBuffers=${snapshot.memory.arrayBuffersMB}MB`,
    );

    try {
      fs.writeFileSync(healthFilePath, JSON.stringify(snapshot));
    } catch { /* non-fatal */ }

    // Also update the simple watchdog heartbeat timestamp
    try {
      fs.writeFileSync(watchdogHeartbeatPath, Date.now().toString());
    } catch { /* non-fatal */ }
  }

  // Write immediately at boot so watchdog has fresh data
  writeHealthSnapshot();

  // Full health snapshot every 5 minutes (console log + file)
  const healthTimer = setInterval(writeHealthSnapshot, 300_000);
  healthTimer.unref();

  // Watchdog heartbeat more frequently (every 60s) — just timestamp
  const wdHeartbeatTimer = setInterval(() => {
    try { fs.writeFileSync(watchdogHeartbeatPath, Date.now().toString()); } catch { /* non-fatal */ }
  }, 60_000);
  wdHeartbeatTimer.unref();

  // ── 17. Wake trigger — resume inference after restart ────────────────────
  //
  // If a .wake file exists in the sessions dir, emit a MessageReceivedEvent
  // to trigger the inference loop on the main session. The file contents
  // become the message (allows pre-restart context to carry over).
  // If the file doesn't exist, no wake trigger fires — normal idle boot.
  //
  // Write the file before restart: echo "Resuming X task" > ~/.eta/sessions/.wake
  const wakePath = path.join(sessionsDir, '.wake');
  const mainSessionKey = config.scheduler?.mainSessionKey;
  if (fs.existsSync(wakePath) && mainSessionKey) {
    let wakeMessage = 'You were restarted. Read today\'s memory file to orient yourself. Do NOT re-write information that already exists in memory files — only write genuinely new findings. If nothing needs attention, just announce you\'re back.';
    try {
      const custom = fs.readFileSync(wakePath, 'utf-8').trim();
      if (custom.length > 0) wakeMessage = custom;
    } catch { /* use default */ }

    // Delete the file immediately so it doesn't re-trigger on next restart
    try { fs.unlinkSync(wakePath); } catch { /* already gone */ }

    // Delay slightly to let channels fully connect before firing inference
    const wakeTimer = setTimeout(() => {
      const userId = mainSessionKey.split(':').pop() ?? 'system';
      const localKey = mainSessionKey.replace(/^main:/, '');
      console.log(`[boot] wake trigger firing: "${wakeMessage.slice(0, 80)}..."`);
      void bus.emit(
        new MessageReceivedEvent(
          mainSessionKey.includes('telegram') ? 'telegram' : 'system',
          userId,
          wakeMessage,
          undefined,
          undefined,
          'boot-wake-trigger',
          localKey,
        ),
      );
    }, 5_000);
    wakeTimer.unref();
  }

  return { bus, runtime, channels, channelManager, scheduler, moduleLoader, subAgentManager, executor, shutdown };
}

// ─── Heartbeat ────────────────────────────────────────────────────────────────

const DEFAULT_HEARTBEAT_PROMPT =
  'Read HEARTBEAT.md if it exists (workspace context). Follow it strictly. ' +
  'Do not infer or repeat old tasks from prior chats. ' +
  'If nothing needs attention, reply HEARTBEAT_OK.';

/**
 * Auto-create the heartbeat job if it doesn't exist in the store.
 * The heartbeat fires every `heartbeatIntervalMs` ms (default 60 min) and
 * runs in an isolated session to avoid polluting the main conversation
 * (which would bust prompt cache and inflate token costs).
 */
function ensureHeartbeatJob(
  store: JobStore,
  schedulerConfig: SchedulerConfig,
  agentConfig: AgentConfig,
): void {
  const existing = store.get('heartbeat');
  if (existing !== undefined) return;

  const everyMs = schedulerConfig.heartbeatIntervalMs ?? 3_600_000; // 60 min default
  const prompt = schedulerConfig.heartbeatPrompt ?? DEFAULT_HEARTBEAT_PROMPT;

  const heartbeat: CronJobDefinition = {
    id: 'heartbeat',
    name: 'Heartbeat',
    schedule: { kind: 'every', everyMs },
    payload: { kind: 'agentTurn', message: prompt },
    delivery: { mode: 'none' },
    sessionTarget: 'isolated',
    enabled: true,
    createdAt: Date.now(),
    mainSessionKey: schedulerConfig.mainSessionKey,
  };

  try {
    store.add(heartbeat);
    console.log(
      `[boot] auto-created heartbeat job (every ${everyMs / 60_000} min)`,
    );
  } catch (err) {
    console.warn('[boot] heartbeat job already exists or could not be created:', String(err));
  }

  void agentConfig; // referenced for future use (agent ID in session key)
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

// ─── EtaConfig → AgentConfig conversion ───────────────────────────────────────

/**
 * Convert the user-facing EtaConfig (from eta.js) to the internal AgentConfig
 * that the rest of boot() expects.
 *
 * This bridges the clean external API with the existing internal types,
 * applying defaults and resolving paths.
 */
function etaConfigToAgentConfig(eta: EtaConfig): AgentConfig {
  const homeDir = process.env.HOME ?? os.homedir();
  const defaultEtaDir = path.resolve(homeDir, '.eta');

  return {
    id: eta.id ?? eta.name.toLowerCase().replace(/[^a-z0-9-]/g, '-'),
    name: eta.name,
    model: eta.model,
    fallbacks: eta.fallbacks,
    contextWindow: eta.contextWindow ?? 131072,
    compactionThreshold: eta.compactionThreshold ?? 0.8,
    maxToolIterations: eta.maxToolIterations ?? 50,
    workspaceDir: eta.workspaceDir ?? path.resolve(defaultEtaDir, 'workspace'),
    sessionsDir: eta.sessionsDir ?? path.resolve(defaultEtaDir, 'sessions'),
    persona: eta.persona ? {
      basePrompt: eta.persona.basePrompt ?? 'SOUL.md',
      contextFiles: eta.persona.contextFiles,
      memoryFiles: eta.persona.memoryFiles,
      longTermMemory: eta.persona.longTermMemory,
      relatedSessions: eta.persona.relatedSessions,
    } : undefined,
    providers: eta.providers.map((p) => ({
      ...p,
    })),
    aliases: eta.aliases,
    channels: eta.channels?.map((ch) => ({
      ...ch,
    })),
    scheduler: eta.scheduler,
    voice: eta.voice,
    compactionInstructions: eta.compactionInstructions,
    chatRelay: eta.chatRelay,
    groupChat: eta.groupChat,
    dmBurst: eta.dmBurst,
    modes: eta.modes,
    defaultLease: eta.defaultLease,
  } as AgentConfig;
}

// ─── Recovery ─────────────────────────────────────────────────────────────────

/**
 * Check for a watchdog recovery file and inject a notification into the main session.
 *
 * The recovery file is written by the watchdog when it restarts the runtime after
 * a crash or hang. We inject a user-facing message into the main session so the
 * agent can surface the error on the next inference turn.
 *
 * If no mainSessionKey is configured, the recovery info is logged to console only.
 * The recovery file is always deleted after processing (whether or not we inject).
 */
function processRecoveryFile(
  sessionsDir: string,
  sessionManager: SessionManager,
  config: AgentConfig,
): void {
  const recoveryPath = path.join(sessionsDir, '.recovery.json');
  if (!fs.existsSync(recoveryPath)) return;

  try {
    const raw = fs.readFileSync(recoveryPath, 'utf-8');
    const recovery = JSON.parse(raw) as RecoveryInfo;

    const mod = recovery.quarantinedModule ? `'${recovery.quarantinedModule}'` : 'none';
    const msg =
      `⚠️ Recovered from ${recovery.reason}. ` +
      `Module ${mod} was quarantined. ` +
      `Error: ${recovery.error}`;

    const mainSessionKey = config.scheduler?.mainSessionKey;
    if (mainSessionKey) {
      sessionManager.getOrCreate(mainSessionKey, config.id);
      // Inject as a user message — agent sees it on next inference turn
      sessionManager.addMessage(mainSessionKey, { role: 'user', content: msg });
      console.log(`[boot] recovery notification injected into session '${mainSessionKey}'`);
    } else {
      console.warn(`[boot] watchdog recovery detected (no mainSessionKey to inject into): ${msg}`);
    }
  } catch (err) {
    console.warn('[boot] failed to process recovery file:', String(err));
  } finally {
    try { fs.unlinkSync(recoveryPath); } catch { /* already deleted or unreadable */ }
  }
}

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
    maxToolIterations: (obj['maxToolIterations'] as number | undefined) ?? 50,
    workspaceDir: obj['workspaceDir'] as string,
    sessionsDir: obj['sessionsDir'] as string,
    persona: applyPersonaDefaults((obj['persona'] as Partial<AgentConfig['persona']> | undefined) ?? {}),
    channels: obj['channels'] as ChannelConfig[],
    providers: obj['providers'] as AgentConfig['providers'],
    aliases: (obj['aliases'] as Record<string, string | { model: string; maxTokens?: number; thinking?: 'adaptive' | 'extended' }> | undefined) ?? {},
    providerAliases: (obj['providerAliases'] as Record<string, string> | undefined) ?? {},
    scheduler: applySchedulerDefaults(obj['scheduler'] as Partial<SchedulerConfig> | undefined),
    compactionInstructions: (obj['compactionInstructions'] as string | undefined),
  };

  return config;
}

function applyPersonaDefaults(persona: Partial<AgentConfig['persona']>): AgentConfig['persona'] {
  return {
    basePrompt: persona.basePrompt,
    contextFiles: persona.contextFiles ?? ['AGENTS.md', 'TOOLS.md'],
    memoryFiles: persona.memoryFiles ?? 'auto',
    longTermMemory: persona.longTermMemory ?? true,
    relatedSessions: persona.relatedSessions,
  };
}

/**
 * Apply defaults to scheduler config. Returns undefined if no scheduler config present.
 */
function applySchedulerDefaults(
  raw: Partial<SchedulerConfig> | undefined,
): SchedulerConfig | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (!raw.schedulerDir) {
    console.warn('[boot] config.scheduler.schedulerDir is required for scheduler — scheduler disabled');
    return undefined;
  }
  return {
    schedulerDir: raw.schedulerDir,
    tickIntervalMs: raw.tickIntervalMs ?? 15_000,
    defaultTimeoutSeconds: raw.defaultTimeoutSeconds ?? 300,
    heartbeatIntervalMs: raw.heartbeatIntervalMs ?? 1_800_000,
    heartbeatPrompt: raw.heartbeatPrompt,
    mainSessionKey: raw.mainSessionKey,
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
  const aliasValue = config.aliases[config.model];
  const modelId = typeof aliasValue === 'string' ? aliasValue : aliasValue?.model ?? config.model;

  return { modelId, providerId: firstProvider.id };
}

/**
 * Create a channel plugin from a ChannelConfig.
 * Returns null and logs a warning for unknown channel types.
 */
function createChannelPlugin(
  channelConfig: ChannelConfig,
  sessionState?: SessionStateStore,
): ChannelPlugin | null {
  switch (channelConfig.type) {
    case 'telegram': {
      const token = channelConfig['token'] as string | undefined;
      if (!token) {
        console.warn('[boot] telegram channel missing token — skipping');
        return null;
      }
      const allowlist = (channelConfig['allowlist'] as number[] | undefined) ?? [];
      const streamDebounceMs = channelConfig['streamDebounceMs'] as number | undefined;
      return new TelegramChannelPlugin(
        { token, allowlist, streamDebounceMs },
        undefined, // botFactory
        sessionState,
      );
    }

    case 'browser': {
      const token = (channelConfig['token'] as string | undefined) ?? 'change-me';
      const port = (channelConfig['port'] as number | undefined) ?? 3737;
      const users = (channelConfig['users'] as any[] | undefined);
      return new BrowserChannelPlugin({ token, port, users });
    }

    case 'shortwave': {
      const serverConfig = channelConfig['server'] as { url?: string; nick?: string } | undefined;
      if (!serverConfig?.url || !serverConfig?.nick) {
        console.warn('[boot] shortwave channel missing server config — skipping');
        return null;
      }
      return new ShortwaveChannelPlugin(channelConfig as any);
    }

    case 'mesh-hub': {
      const meshPort = (channelConfig['port'] as number | undefined) ?? 9800;
      const bindAddress = (channelConfig['bindAddress'] as string | undefined) ?? '0.0.0.0';
      const keyPath = channelConfig['keyPath'] as string | undefined;
      const peerId = (channelConfig['peerId'] as string | undefined) ?? 'hub';
      const trustedPeers = (channelConfig['trustedPeers'] as Record<string, any> | undefined) ?? {};
      const trustedPeersPath = channelConfig['trustedPeersPath'] as string | undefined;
      const allowRegistration = channelConfig['allowRegistration'] as boolean | undefined;
      const hubAcceptTasksFrom = channelConfig['acceptTasksFrom'] as string[] | undefined;
      if (!keyPath) {
        console.warn('[boot] mesh-hub channel missing keyPath — skipping');
        return null;
      }
      return new MeshHubPlugin({ type: 'mesh-hub', port: meshPort, bindAddress, keyPath, peerId, trustedPeers, trustedPeersPath, allowRegistration, acceptTasksFrom: hubAcceptTasksFrom });
    }

    case 'mesh-spoke': {
      const hubUrl = channelConfig['hubUrl'] as string | undefined;
      const peerId = channelConfig['peerId'] as string | undefined;
      const keyPath = channelConfig['keyPath'] as string | undefined;
      const hubPublicKey = channelConfig['hubPublicKey'] as string | undefined;
      const capabilities = (channelConfig['capabilities'] as string[] | undefined) ?? [];
      const reconnectIntervalMs = channelConfig['reconnectIntervalMs'] as number | undefined;
      const spokeAcceptTasksFrom = channelConfig['acceptTasksFrom'] as string[] | undefined;
      if (!hubUrl || !peerId || !keyPath) {
        console.warn('[boot] mesh-spoke channel missing hubUrl/peerId/keyPath — skipping');
        return null;
      }
      return new MeshSpokePlugin({ type: 'mesh-spoke', hubUrl, peerId, keyPath, hubPublicKey, capabilities, reconnectIntervalMs, acceptTasksFrom: spokeAcceptTasksFrom });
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

    const description = `${config.name ?? config.id} — Eta agent. Use /status for session info.`;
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
  _toolRegistry: ToolRegistry,
): Array<{ command: string; description: string }> {
  // Operational commands only — tools are the agent's business, not the user's.
  const commands: Array<{ command: string; description: string }> = [
    { command: 'status', description: 'Session info — model, tokens, uptime' },
    { command: 'reset', description: 'Clear conversation and start fresh' },
    { command: 'safemode', description: 'Quarantine history (recoverable)' },
    { command: 'unquarantine', description: 'Restore quarantined history' },
    { command: 'help', description: 'Show available commands' },
  ];

  return commands;
}

