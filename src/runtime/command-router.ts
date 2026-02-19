/**
 * src/runtime/command-router.ts
 *
 * CommandRouter — handles slash commands that bypass the inference loop.
 *
 * Slash commands are zero-token operations: they respond directly without
 * going through model inference, tool execution, or session history.
 *
 * The router is called BEFORE the in-flight concurrency guard in AgentRuntime,
 * meaning commands like /stop work even when inference is running.
 *
 * Design:
 * - Commands emit MessageSendEvent directly on the bus
 * - Command messages are NOT added to session history
 * - Unknown /commands return false (fall through to inference)
 * - Each command is a method on the class for readability
 */

import type { EventBus } from '../core/event-bus.js';
import { MessageReceivedEvent, MessageSendEvent } from '../core/event-types.js';
import type { SessionManager } from '../sessions/index.js';
import type { ToolRegistry } from '../tools/index.js';
import type { AgentConfig } from './types.js';

const SOURCE = 'command-router';

// ─── Known Commands ───────────────────────────────────────────────────────────

const KNOWN_COMMANDS = new Set([
  '/status',
  '/stop',
  '/reset',
  '/help',
  '/start',
  '/model',
]);

// ─── CommandRouter ────────────────────────────────────────────────────────────

export class CommandRouter {
  private cancellationMap: Map<string, { cancelled: boolean }> | null = null;
  private cancelInferenceFn: ((sessionKey: string) => boolean) | null = null;

  constructor(
    private readonly config: AgentConfig,
    private readonly bus: EventBus,
    private readonly sessionManager: SessionManager,
    private readonly toolRegistry: ToolRegistry,
  ) {}

  /**
   * Provide a reference to the runtime's cancellation token map.
   * Called during boot after AgentRuntime is constructed.
   */
  setCancellationMap(map: Map<string, { cancelled: boolean }>): void {
    this.cancellationMap = map;
  }

  /**
   * Provide a callback to AgentRuntime.cancelInference().
   * This handles clearing in-flight and queue state in addition to setting the flag.
   */
  setCancelInference(fn: (sessionKey: string) => boolean): void {
    this.cancelInferenceFn = fn;
  }

  /**
   * Try to handle a message as a slash command.
   * Returns true if handled (response already emitted), false if not a command.
   */
  async handle(event: MessageReceivedEvent, sessionKey: string): Promise<boolean> {
    const text = event.content.trim();
    if (!text.startsWith('/')) return false;

    // Parse: /command arg1 arg2 ...
    const spaceIdx = text.indexOf(' ');
    const command = (spaceIdx === -1 ? text : text.slice(0, spaceIdx)).toLowerCase();
    const args = spaceIdx === -1 ? '' : text.slice(spaceIdx + 1).trim();

    if (!KNOWN_COMMANDS.has(command)) return false;

    console.log(`[${SOURCE}] slash command: ${command}${args ? ` (args: ${args})` : ''}`);

    let responseText: string;

    switch (command) {
      case '/status':
        responseText = this.handleStatus(sessionKey);
        break;
      case '/stop':
        responseText = this.handleStop(sessionKey);
        break;
      case '/reset':
        responseText = await this.handleReset(sessionKey);
        break;
      case '/help':
        responseText = this.handleHelp();
        break;
      case '/start':
        responseText = this.handleStart();
        break;
      case '/model':
        responseText = this.handleModel(args);
        break;
      default:
        return false;
    }

    // Emit response directly — no inference, no session history
    this.bus.emitSync(
      new MessageSendEvent(
        event.channel,
        event.userId,
        responseText.slice(0, 4000), // Telegram limit safety
        undefined,
        undefined,
        SOURCE,
        sessionKey,
      ),
    );

    return true;
  }

  // ─── Command Handlers ───────────────────────────────────────────────────────

  private handleStatus(sessionKey: string): string {
    const history = this.sessionManager.getHistory(sessionKey);
    const budget = this.sessionManager.getTokenBudget(sessionKey);
    const messageCount = history.length;
    const uptimeSeconds = Math.floor(process.uptime());
    const uptimeStr = formatUptime(uptimeSeconds);

    return [
      `🌀 ${this.config.name ?? this.config.id}`,
      '',
      `🧠 Model: ${this.config.model}`,
      `💬 Messages: ${messageCount}`,
      `📊 Tokens: ${budget.used.toLocaleString()} / ${budget.limit.toLocaleString()} (${Math.round((budget.used / budget.limit) * 100)}%)`,
      `🔑 Session: ${sessionKey}`,
      `⏱️ Uptime: ${uptimeStr}`,
    ].join('\n');
  }

  private handleStop(sessionKey: string): string {
    if (this.cancelInferenceFn) {
      const cancelled = this.cancelInferenceFn(sessionKey);
      if (cancelled) {
        return '🛑 Inference cancelled.';
      }
      return '💤 Nothing running to stop.';
    }

    // Fallback: use cancellation map directly
    if (!this.cancellationMap) {
      return '⚠️ Cancellation not configured.';
    }

    const token = this.cancellationMap.get(sessionKey);
    if (!token) {
      return '💤 Nothing running to stop.';
    }

    token.cancelled = true;
    return '🛑 Inference cancelled.';
  }

  private async handleReset(sessionKey: string): Promise<string> {
    try {
      this.sessionManager.archive(sessionKey);
      return '🔄 Session cleared. Next message starts fresh.';
    } catch {
      return '🔄 Session reset. Next message starts fresh.';
    }
  }

  private handleHelp(): string {
    return [
      `🌀 ${this.config.name ?? this.config.id}`,
      '',
      '/status — session info (model, tokens, uptime)',
      '/stop — cancel current inference',
      '/reset — clear conversation and start fresh',
      '/model — show model info, or /model <alias> to resolve',
      '/help — this message',
      '',
      `Model: ${this.config.model} | Context: ${this.config.contextWindow.toLocaleString()} tokens`,
    ].join('\n');
  }

  private handleStart(): string {
    return `🌀 ${this.config.name ?? this.config.id}\nModel: ${this.config.model}\nReady.`;
  }

  private handleModel(args: string): string {
    if (!args) {
      // No args: show current model + all aliases
      const aliases = this.config.aliases ?? {};
      const aliasEntries = Object.entries(aliases);

      const lines = [
        `🧠 Current model: ${this.config.model}`,
      ];

      if (aliasEntries.length > 0) {
        lines.push('');
        lines.push('Aliases:');
        for (const [alias, modelId] of aliasEntries) {
          const marker = alias === this.config.model ? ' ← active' : '';
          lines.push(`  ${alias} → ${modelId}${marker}`);
        }
      } else {
        lines.push('No aliases configured.');
      }

      return lines.join('\n');
    }

    // With arg: resolve what the alias points to
    const aliases = this.config.aliases ?? {};
    const resolved = aliases[args];
    if (resolved) {
      return `🧠 ${args} → ${resolved}`;
    }

    return `❓ Unknown alias: ${args}`;
  }
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

function formatUptime(seconds: number): string {
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  const remainingMin = minutes % 60;
  if (hours < 24) return `${hours}h ${remainingMin}m`;
  const days = Math.floor(hours / 24);
  const remainingHours = hours % 24;
  return `${days}d ${remainingHours}h`;
}
