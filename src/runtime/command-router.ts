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

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execSync } from 'node:child_process';
import type { EventBus } from '../core/event-bus.js';
import { MessageReceivedEvent, MessageSendEvent } from '../core/event-types.js';
import type { SessionManager } from '../sessions/index.js';
import type { SessionOverrideManager } from '../sessions/session-overrides.js';
import type { SessionStateStore } from '../sessions/session-state.js';
import type { ToolRegistry } from '../tools/index.js';
import { resolveThinkingApproval } from '../tools/core/thinking.js';
import type { AgentConfig } from './types.js';

const SOURCE = 'command-router';

// ─── Known Commands ───────────────────────────────────────────────────────────

const KNOWN_COMMANDS = new Set([
  '/status',
  '/stop',
  '/reset',
  '/safemode',
  '/unquarantine',
  '/help',
  '/start',
  '/model',
  '/mode',
  '/debug',
  '/reload',
  '/restart',
  '/update',
  '/thinking-approve',
  '/thinking-deny',
]);

// ─── CommandRouter ────────────────────────────────────────────────────────────

export class CommandRouter {
  private cancellationMap: Map<string, { cancelled: boolean }> | null = null;
  private cancelInferenceFn: ((sessionKey: string) => boolean) | null = null;
  private overrideManager: SessionOverrideManager | null = null;
  private sessionState: SessionStateStore | null = null;

  constructor(
    private readonly config: AgentConfig,
    private readonly bus: EventBus,
    private readonly sessionManager: SessionManager,
    private readonly toolRegistry: ToolRegistry,
  ) {}

  /**
   * Provide a reference to the session override manager.
   * Called during boot after SessionOverrideManager is constructed.
   */
  setOverrideManager(manager: SessionOverrideManager): void {
    this.overrideManager = manager;
  }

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
   * Provide a reference to the session state store for /debug.
   */
  setSessionState(state: SessionStateStore): void {
    this.sessionState = state;
  }

  /**
   * Try to handle a message as a slash command.
   * Returns true if handled (response already emitted), false if not a command.
   */
  async handle(event: MessageReceivedEvent, sessionKey: string): Promise<boolean> {
    const text = event.content.trim();
    if (!text.startsWith('/')) return false;

    // Parse: /command arg1 arg2 ...
    // In Telegram group chats, commands include @botname suffix: /status@MyBot
    // Strip the @suffix to normalize before matching.
    const spaceIdx = text.indexOf(' ');
    const rawCommand = (spaceIdx === -1 ? text : text.slice(0, spaceIdx)).toLowerCase();
    const atIdx = rawCommand.indexOf('@');
    const command = atIdx === -1 ? rawCommand : rawCommand.slice(0, atIdx);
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
      case '/safemode': {
        const q = this.sessionManager.quarantine(sessionKey, 'manual /safemode');
        responseText = q
          ? `🛡️ Safe mode: quarantined ${q.count} messages (system prompt kept). /unquarantine restores them.`
          : '🛡️ Nothing to quarantine.';
        break;
      }
      case '/unquarantine': {
        const r = this.sessionManager.restoreQuarantine(sessionKey);
        responseText = r
          ? `♻️ Restored ${r.count} quarantined messages ahead of the current conversation.`
          : 'Nothing quarantined for this session.';
        break;
      }
      case '/help':
        responseText = this.handleHelp();
        break;
      case '/start':
        responseText = this.handleStart();
        break;
      case '/model':
        responseText = this.handleModel(args);
        break;
      case '/mode':
        responseText = this.handleMode(sessionKey, args);
        break;
      case '/debug':
        responseText = this.handleDebug(sessionKey);
        break;
      case '/reload':
        responseText = this.handleReload();
        break;
      case '/restart':
        responseText = await this.handleRestart(args);
        break;
      case '/update':
        responseText = await this.handleUpdate(sessionKey);
        break;
      case '/thinking-approve':
        responseText = this.handleThinkingApproval(args, true);
        break;
      case '/thinking-deny':
        responseText = this.handleThinkingApproval(args, false);
        break;
      default:
        return false;
    }

    // Emit response directly — no inference, no session history
    const sendEvent = new MessageSendEvent(
      event.channel,
      event.userId,
      responseText.slice(0, 4000), // Telegram limit safety
      undefined,
      undefined,
      SOURCE,
      sessionKey,
    );
    this.bus.emitSync(sendEvent);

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

  private killExecProcessesFn: ((sessionKey: string) => number) | null = null;

  /**
   * Provide a callback to kill all exec processes for a session.
   */
  setKillExecProcesses(fn: (sessionKey: string) => number): void {
    this.killExecProcessesFn = fn;
  }

  private handleStop(sessionKey: string): string {
    const parts: string[] = [];

    // Kill any running exec processes for this session
    if (this.killExecProcessesFn) {
      const killed = this.killExecProcessesFn(sessionKey);
      if (killed > 0) {
        parts.push(`🔪 Killed ${killed} exec process${killed > 1 ? 'es' : ''}.`);
      }
    }

    if (this.cancelInferenceFn) {
      const cancelled = this.cancelInferenceFn(sessionKey);
      if (cancelled) {
        parts.push('🛑 Inference cancelled.');
        return parts.join(' ');
      }
      if (parts.length === 0) {
        return '💤 Nothing running to stop.';
      }
      return parts.join(' ');
    }

    // Fallback: use cancellation map directly
    if (!this.cancellationMap) {
      if (parts.length > 0) return parts.join(' ');
      return '⚠️ Cancellation not configured.';
    }

    const token = this.cancellationMap.get(sessionKey);
    if (!token) {
      if (parts.length > 0) return parts.join(' ');
      return '💤 Nothing running to stop.';
    }

    token.cancelled = true;
    parts.push('🛑 Inference cancelled.');
    return parts.join(' ');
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
      '/safemode — quarantine history (recoverable), keep system prompt',
      '/unquarantine — restore the last quarantined history',
      '/model — show model info, or /model <alias> to resolve',
      '/update — git pull + build + restart',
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
        for (const [alias, value] of aliasEntries) {
          const modelId = typeof value === 'string' ? value : value.model;
          const extras = typeof value === 'object' && value.maxTokens ? ` (maxTokens: ${value.maxTokens})` : '';
          const marker = alias === this.config.model ? ' ← active' : '';
          lines.push(`  ${alias} → ${modelId}${extras}${marker}`);
        }
      } else {
        lines.push('No aliases configured.');
      }

      return lines.join('\n');
    }

    // With arg: resolve what the alias points to
    const aliases = this.config.aliases ?? {};
    const value = aliases[args];
    if (value) {
      const resolved = typeof value === 'string' ? value : `${value.model} (maxTokens: ${value.maxTokens ?? 'default'})`;
      return `🧠 ${args} → ${resolved}`;
    }

    return `❓ Unknown alias: ${args}`;
  }

  // ─── /mode — switch inference mode with lease ───────────────────────────────

  private handleMode(sessionKey: string, args: string): string {
    if (!this.overrideManager) {
      return '⚠️ Mode switching not configured.';
    }

    const modes = this.config.modes ?? {};
    const modeNames = Object.keys(modes);
    console.log(`[command-router] /mode: config.modes =`, JSON.stringify(modes));

    if (!args) {
      // No args: show current mode + available modes
      const override = this.overrideManager.getOverride(sessionKey);
      const leaseInfo = this.overrideManager.getLeaseInfo(sessionKey);

      const lines: string[] = [];

      if (override) {
        lines.push(`🎯 Active mode override:`);
        lines.push(`  Model: ${override.config.model ?? 'base'}`);
        lines.push(`  Thinking: ${override.config.thinking?.budgetTokens ?? 0} tokens`);
        lines.push(`  Max output: ${override.config.maxTokens ?? 'default'}`);
        lines.push(`  Lease: ${leaseInfo?.remaining ?? 'unknown'}`);
        if (override.reason) {
          lines.push(`  Reason: ${override.reason}`);
        }
      } else {
        lines.push(`🎯 Base configuration (no override active)`);
        lines.push(`  Model: ${this.config.model}`);
      }

      if (modeNames.length > 0) {
        lines.push('');
        lines.push('Available modes:');
        for (const [name, preset] of Object.entries(modes)) {
          const thinkingStr = preset.effort
            ? `effort=${preset.effort}`
            : preset.thinking > 0 ? `thinking=${preset.thinking}` : 'no thinking';
          lines.push(`  ${name}: model=${preset.model}, ${thinkingStr}, max=${preset.maxTokens}`);
        }
        lines.push('');
        lines.push('Usage: /mode <name> [turns]');
        lines.push('       /mode reset');
      } else {
        lines.push('');
        lines.push('No modes configured in eta.js.');
      }

      return lines.join('\n');
    }

    // Parse args: /mode <name> [turns] or /mode reset
    const parts = args.split(/\s+/);
    const modeName = parts[0].toLowerCase();

    if (modeName === 'reset' || modeName === 'off' || modeName === 'base') {
      if (this.overrideManager.clearOverride(sessionKey, 'manual')) {
        return '🎯 Mode reset. Returned to base configuration.';
      } else {
        return '🎯 No active mode override to reset.';
      }
    }

    // Look up mode preset
    const preset = modes[modeName];
    if (!preset) {
      const available = modeNames.join(', ') || 'none';
      return `❓ Unknown mode: ${modeName}\nAvailable: ${available}`;
    }

    // Parse optional turns argument — mode-level lease overrides default
    let turns = preset.lease?.turns ?? 10;
    if (parts.length > 1) {
      const parsedTurns = parseInt(parts[1], 10);
      if (!isNaN(parsedTurns) && parsedTurns > 0) {
        turns = parsedTurns;
      }
    }

    // Apply the mode
    this.overrideManager.applyMode(
      sessionKey,
      preset,
      { type: 'turns', remaining: turns },
      `Manual /mode command`,
    );

    const thinkingDisplay = preset.effort
      ? `effort=${preset.effort} (adaptive)`
      : preset.thinking > 0 ? `${preset.thinking} tokens` : 'disabled';

    return [
      `🎯 Mode switched to: ${modeName}`,
      '',
      `Model: ${preset.model}`,
      `Thinking: ${thinkingDisplay}`,
      `Max output: ${preset.maxTokens} tokens`,
      `Lease: ${turns} turns`,
      '',
      `Mode will automatically expire after ${turns} inference turns.`,
      `Use /mode reset to return to base configuration early.`,
    ].join('\n');
  }

  // ─── /debug — dump session state for diagnostics ───────────────────────────

  private handleDebug(sessionKey: string): string {
    const lines: string[] = ['🔍 **Session Debug**', ''];

    // Session key
    lines.push(`**Session:** \`${sessionKey}\``);

    // Session state
    if (this.sessionState) {
      const state = this.sessionState.get(sessionKey);
      const inFlight = this.sessionState.isInFlight(sessionKey);
      const hasQueued = this.sessionState.hasQueuedMessages(sessionKey);
      const isGroup = state.isGroup;
      const hasBurst = this.sessionState.hasDmBurst?.(sessionKey) ?? false;

      lines.push(`**In-flight:** ${inFlight ? '⚠️ YES' : '✅ no'}`);
      if (inFlight && state.inference) {
        lines.push(`  Cancelled: ${state.inference.cancellationToken.cancelled}`);
        lines.push(`  Has abort controller: ${!!state.inference.abortController}`);
      }
      lines.push(`**Queued messages:** ${hasQueued ? '⚠️ YES' : 'none'}`);
      lines.push(`**DM burst timer active:** ${hasBurst ? '⚠️ YES' : 'no'}`);
      lines.push(`**Group session:** ${isGroup}`);
    } else {
      lines.push('⚠️ Session state not available');
    }

    // Override state
    lines.push('');
    if (this.overrideManager) {
      const override = this.overrideManager.getOverride(sessionKey);
      if (override) {
        lines.push('**Active override:**');
        lines.push(`  Model: ${override.config.model ?? 'base'}`);
        const tc = override.config.thinking;
        if (tc) {
          lines.push(`  Thinking enabled: ${tc.enabled}`);
          lines.push(`  Thinking mode: ${tc.mode ?? 'not set'}`);
          lines.push(`  Thinking effort: ${tc.effort ?? 'not set'}`);
          lines.push(`  Budget tokens: ${tc.budgetTokens}`);
        } else {
          lines.push('  Thinking: not configured');
        }
        lines.push(`  Max tokens: ${override.config.maxTokens ?? 'default'}`);
        if (override.reason) lines.push(`  Reason: ${override.reason}`);
        const lease = override.lease;
        if (lease) {
          lines.push(`  Lease: ${lease.type}${lease.type === 'turns' ? ` (${lease.remaining} remaining)` : ''}`);
        }
      } else {
        lines.push('**Override:** none (base config)');
      }
    }

    // Session history stats
    lines.push('');
    try {
      const history = this.sessionManager.getHistory(sessionKey);
      const msgCount = history.length;
      const userMsgs = history.filter(m => m.role === 'user').length;
      const assistantMsgs = history.filter(m => m.role === 'assistant').length;
      const toolMsgs = history.filter(m => m.role === 'tool').length;
      lines.push(`**History:** ${msgCount} messages (${userMsgs} user, ${assistantMsgs} assistant, ${toolMsgs} tool)`);
    } catch {
      lines.push('**History:** session not found');
    }

    // Base config
    lines.push('');
    lines.push(`**Base model:** ${this.config.model}`);

    return lines.join('\n');
  }

  // ─── /thinking-approve, /thinking-deny — resolve pending max requests ──────

  /**
   * Handle a thinking-approval callback from an inline button click.
   * Token-based — lookup is in the thinking tool's module-level registry.
   * Returns a user-visible string, but does NOT get added to inference history
   * (command responses never do).
   */
  private handleThinkingApproval(args: string, approved: boolean): string {
    const token = args.trim().split(/\s+/)[0];
    if (!token) {
      return '⚠️ Missing approval token.';
    }
    const resolved = resolveThinkingApproval(token, approved);
    if (!resolved) {
      return approved
        ? '⚠️ No pending thinking approval matches that token (timed out or already handled).'
        : '⚠️ No pending thinking request to deny (timed out or already handled).';
    }
    return approved
      ? '✅ Max thinking approved.'
      : '❌ Max thinking denied.';
  }

  // ─── /reload — preview config changes ───────────────────────────────────────

  private handleReload(): string {
    const configPath = this.resolveConfigPath();
    if (!configPath) {
      return '⚠️ Cannot locate eta.js config file.';
    }

    try {
      // Run eta.js in dry-run mode — dumps config as JSON and exits.
      // Use process.execPath (the binary running this runtime) instead of bare
      // `node` from PATH — subprocesses spawned by execSync inherit the parent's
      // PATH, which under nvm + watchdog launch does NOT contain the nvm node
      // path. Resolving via process.execPath guarantees the Node version that
      // runs the dry-run matches the version running the runtime (i.e. ESM-capable).
      const nodeBin = process.execPath;
      const result = execSync(
        `"${nodeBin}" "${configPath}"`,
        { timeout: 10_000, encoding: 'utf-8', env: { ...process.env, ETA_DRY_RUN: '1' } },
      ).trim();

      // Be tolerant of stdout chatter before the JSON line — dotenv@17+ writes
      // tip messages to stdout, and other loaders may do similar. Find the
      // first '{' and parse from there.
      const jsonStart = result.indexOf('{');
      if (jsonStart === -1) {
        throw new Error(`No JSON config found in dry-run output: ${result.slice(0, 200)}`);
      }
      const newConfig = JSON.parse(result.slice(jsonStart));
      const diff = diffConfigs(this.config, newConfig);

      if (diff.length === 0) {
        return '🔄 Config reload preview:\n\n✅ No changes detected.';
      }

      return [
        '🔄 Config reload preview:',
        '',
        ...diff,
        '',
        '⚠️ Send /restart confirm to apply (backs up current config first).',
      ].join('\n');
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return `⚠️ Reload preview failed:\n${msg.slice(0, 500)}`;
    }
  }

  // ─── /restart — backup config + SIGTERM ─────────────────────────────────────

  private async handleRestart(args: string): Promise<string> {
    const configPath = this.resolveConfigPath();
    if (!configPath) {
      return '⚠️ Cannot locate eta.js config file.';
    }

    if (args !== 'confirm') {
      return [
        '⚠️ This will restart the runtime.',
        '',
        `Config: ${configPath}`,
        `Backup: ${configPath}.bak`,
        '',
        'Send /restart confirm to proceed.',
      ].join('\n');
    }

    // Backup current config
    try {
      fs.copyFileSync(configPath, `${configPath}.bak`);
      console.log(`[${SOURCE}] config backed up to ${configPath}.bak`);
    } catch (err) {
      return `⚠️ Failed to backup config: ${err instanceof Error ? err.message : String(err)}`;
    }

    // Write restart sentinel for the watchdog. If the watchdog is running,
    // it will see the file within 30s and send SIGTERM gracefully.
    // As a fallback (no watchdog), self-SIGTERM after a brief delay.
    const sentinelPath = path.join(this.config.sessionsDir, '.restart-requested');
    try {
      fs.writeFileSync(sentinelPath, Date.now().toString());
      console.log(`[${SOURCE}] /restart confirmed — wrote sentinel for watchdog`);
    } catch (err) {
      console.warn(`[${SOURCE}] failed to write restart sentinel: ${err}`);
    }

    // Fallback: if watchdog doesn't pick it up within 45s, self-SIGTERM.
    // The watchdog polls the sentinel every 5s, so 45s is generous.
    // If there's no watchdog, this ensures the process still dies.
    // If the watchdog IS running, it will pick up the sentinel long before this fires.
    setTimeout(() => {
      console.log(`[${SOURCE}] watchdog didn't restart us after 45s — sending SIGTERM to self (pid ${process.pid})`);
      process.kill(process.pid, 'SIGTERM');
    }, 45_000);

    return '🔄 Config backed up. Restart requested — watchdog will restart the process shortly.';
  }

  // ─── /update — git pull + build + restart ───────────────────────────────────

  private async handleUpdate(sessionKey: string): Promise<string> {
    const repoDir = this.resolveRepoDir();
    if (!repoDir) {
      return '⚠️ Cannot locate runtime source directory.';
    }

    const name = this.config.name ?? this.config.id;
    const lines: string[] = [`🔄 ${name} updating...`, ''];

    // Step 1: git pull
    try {
      const pullOutput = execSync('git pull origin main 2>&1', {
        cwd: repoDir,
        timeout: 30_000,
        encoding: 'utf-8',
      }).trim();
      lines.push(`📥 git pull: ${pullOutput.split('\n').pop() ?? pullOutput}`);

      if (pullOutput.includes('Already up to date')) {
        lines.push('', '✅ Already on latest. No restart needed.');
        return lines.join('\n');
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      lines.push(`❌ git pull failed: ${msg.slice(0, 300)}`);
      return lines.join('\n');
    }

    // Step 2: npm run build
    // Resolve npm alongside the running node binary — under nvm, npm lives in
    // the same bin/ as node, but the watchdog-launched runtime's PATH doesn't
    // include that directory. Prepend it so npm resolves correctly. Fall back
    // to bare 'npm' (PATH lookup) if for some reason the colocated binary is
    // missing (e.g. system node without npm beside it).
    const nodeDir = path.dirname(process.execPath);
    const colocatedNpm = path.join(nodeDir, 'npm');
    const npmCmd = fs.existsSync(colocatedNpm) ? `"${colocatedNpm}"` : 'npm';
    const childEnv = {
      ...process.env,
      PATH: `${nodeDir}${path.delimiter}${process.env.PATH ?? ''}`,
    };
    try {
      const buildOutput = execSync(`${npmCmd} run build 2>&1`, {
        cwd: repoDir,
        timeout: 60_000,
        encoding: 'utf-8',
        env: childEnv,
      }).trim();
      const lastLine = buildOutput.split('\n').pop() ?? '';
      lines.push(`🔨 build: ${lastLine}`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      lines.push(`❌ build failed: ${msg.slice(0, 300)}`);
      lines.push('', '⚠️ Not restarting — build failed. Previous version still running.');
      return lines.join('\n');
    }

    // Step 3: trigger restart (same as /restart confirm)
    const sentinelPath = path.join(this.config.sessionsDir, '.restart-requested');
    try {
      fs.writeFileSync(sentinelPath, Date.now().toString());
    } catch {
      // Non-fatal — fallback SIGTERM will handle it
    }

    setTimeout(() => {
      console.log(`[${SOURCE}] /update watchdog fallback — sending SIGTERM to self (pid ${process.pid})`);
      process.kill(process.pid, 'SIGTERM');
    }, 45_000);

    lines.push('', '🚀 Restarting with new code...');
    return lines.join('\n');
  }

  // ─── Source directory resolution ────────────────────────────────────────────

  /**
   * Resolve the runtime source repository directory.
   * Uses import.meta.url to find the dist/ directory, then goes up to repo root.
   * Falls back to finding package.json up from the running script.
   */
  private resolveRepoDir(): string | null {
    try {
      // This file lives at dist/runtime/command-router.js → repo root is ../../
      const thisFile = fileURLToPath(import.meta.url);
      const distDir = path.resolve(path.dirname(thisFile), '..');
      const repoDir = path.resolve(distDir, '..');

      // Verify it's actually a repo root
      if (fs.existsSync(path.join(repoDir, 'package.json')) &&
          fs.existsSync(path.join(repoDir, '.git'))) {
        return repoDir;
      }
    } catch {
      // import.meta.url might not resolve cleanly in all environments
    }

    // Fallback: walk up from process.argv[1]
    let dir = path.dirname(process.argv[1] ?? '');
    for (let i = 0; i < 5; i++) {
      if (fs.existsSync(path.join(dir, 'package.json')) &&
          fs.existsSync(path.join(dir, '.git'))) {
        return dir;
      }
      dir = path.dirname(dir);
    }

    return null;
  }

  // ─── Config path resolution ─────────────────────────────────────────────────

  private resolveConfigPath(): string | null {
    // Check process.argv for the config script path
    const argv1 = process.argv[1];
    if (argv1 && argv1.endsWith('.js') && fs.existsSync(argv1)) {
      return path.resolve(argv1);
    }

    // Fallback: check ~/.eta/eta.js
    const homeDir = process.env.HOME ?? os.homedir();
    const defaultPath = path.resolve(homeDir, '.eta/eta.js');
    if (fs.existsSync(defaultPath)) {
      return defaultPath;
    }

    return null;
  }
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

/**
 * Diff two config objects and return human-readable change descriptions.
 */
function diffConfigs(current: AgentConfig, next: Record<string, unknown>): string[] {
  const changes: string[] = [];

  // Model
  if (next['model'] !== current.model) {
    changes.push(`🧠 Model: ${current.model} → ${next['model']}`);
  }

  // Aliases
  const nextAliases = (next['aliases'] ?? {}) as Record<string, string | { model: string; maxTokens?: number; thinking?: string }>;
  const currAliases = current.aliases ?? {};
  const aliasStr = (v: string | { model: string; maxTokens?: number } | undefined): string => {
    if (!v) return '(new)';
    return typeof v === 'string' ? v : `${v.model}${v.maxTokens ? ` (maxTokens: ${v.maxTokens})` : ''}`;
  };
  for (const [alias, value] of Object.entries(nextAliases)) {
    if (JSON.stringify(currAliases[alias]) !== JSON.stringify(value)) {
      changes.push(`  ${alias}: ${aliasStr(currAliases[alias])} → ${aliasStr(value)}`);
    }
  }
  for (const alias of Object.keys(currAliases)) {
    if (!(alias in nextAliases)) {
      changes.push(`  ${alias}: ${aliasStr(currAliases[alias])} → (removed)`);
    }
  }

  // Context window
  if (next['contextWindow'] !== undefined && next['contextWindow'] !== current.contextWindow) {
    changes.push(`📐 Context window: ${current.contextWindow} → ${next['contextWindow']}`);
  }

  // Max tool iterations
  if (next['maxToolIterations'] !== undefined && next['maxToolIterations'] !== current.maxToolIterations) {
    changes.push(`🔧 Max iterations: ${current.maxToolIterations} → ${next['maxToolIterations']}`);
  }

  // Fallbacks
  const nextFallbacks = (next['fallbacks'] ?? []) as string[];
  const currFallbacks = current.fallbacks ?? [];
  if (JSON.stringify(nextFallbacks) !== JSON.stringify(currFallbacks)) {
    changes.push(`🔄 Fallbacks: [${currFallbacks.join(', ')}] → [${nextFallbacks.join(', ')}]`);
  }

  // Channels (just count)
  const nextChannels = (next['channels'] ?? []) as unknown[];
  if (nextChannels.length !== current.channels.length) {
    changes.push(`📡 Channels: ${current.channels.length} → ${nextChannels.length}`);
  }

  // Providers (just count)
  const nextProviders = (next['providers'] ?? []) as unknown[];
  if (nextProviders.length !== current.providers.length) {
    changes.push(`🔌 Providers: ${current.providers.length} → ${nextProviders.length}`);
  }

  return changes;
}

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
