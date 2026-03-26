/**
 * src/runtime/context-builder.ts
 *
 * ContextBuilder — assembles the full system prompt from multiple sources.
 *
 * Assembly order (matches architecture doc §4.2):
 *   1. Base persona — literal string or file from workspaceDir
 *   2. Workspace context files — AGENTS.md, TOOLS.md, USER.md, etc.
 *   3. Memory context — MEMORY.md (optional), today's daily log, yesterday's
 *   4. Runtime context — date/time/tz, model, session key, token budget
 *   5. Channel context — channel name and capabilities summary
 *
 * Token budget:
 *   System prompt gets up to 25% of contextWindow.
 *   MEMORY.md is hard-capped at 20,000 chars (matching OpenClaw behaviour).
 *   If files exceed the budget, they are truncated from the bottom (least
 *   important files last in the list, so they're dropped first).
 *
 * File reading:
 *   Uses fs.readFileSync — workspace files are local and small.
 *   Missing files → warning logged, file skipped (no crash).
 *
 * Design:
 *   - No singletons — instantiate per boot
 *   - SessionManager is passed into buildRuntimeContext for live token data
 *   - All paths resolved relative to config.workspaceDir
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import type { AgentConfig, RelatedSessionConfig } from './types.js';
import type { SessionManager } from '../sessions/index.js';
import type { SessionMessage } from '../sessions/types.js';
import type { SystemPromptTier } from '../providers/types.js';
import type { SkillLoader, SkillContextEntry } from '../skills/index.js';
import type { ModelRouter } from '../providers/index.js';

// ─── Constants ────────────────────────────────────────────────────────────────

/** Fraction of contextWindow reserved for the system prompt */
const SYSTEM_PROMPT_BUDGET_FRACTION = 0.25;

/** Hard cap on MEMORY.md content (chars) — matches OpenClaw behaviour */
const MEMORY_MD_CHAR_CAP = 20_000;

/** Approximate chars per token (heuristic, same as TokenEstimator) */
const CHARS_PER_TOKEN = 4;

const SOURCE = 'context-builder';

// ─── ContextBuilder ───────────────────────────────────────────────────────────

/** Channel failure info for runtime context injection */
export interface ChannelFailureInfo {
  channelId: string;
  error: string;
}

export class ContextBuilder {
  /** Failed channels to surface in the runtime context block */
  private failures: ChannelFailureInfo[] = [];
  /** Skill loader for context injection */
  private skillLoader?: SkillLoader;
  /** Model router for fallback detection */
  private modelRouter?: ModelRouter;

  constructor(private readonly config: AgentConfig) {}

  /**
   * Set the model router for fallback state detection.
   * Called after ModelRouter is created in boot().
   */
  setModelRouter(router: ModelRouter): void {
    this.modelRouter = router;
  }

  /**
   * Set the skill loader for context-aware skill injection.
   * Called after SkillLoader is created in boot().
   */
  setSkillLoader(loader: SkillLoader): void {
    this.skillLoader = loader;
  }

  /**
   * Set channel failures to inject into the runtime context block.
   * Called by boot() after channel startup so the agent sees failures
   * on its very first inference turn and can investigate/restart them.
   */
  setChannelFailures(failures: ChannelFailureInfo[]): void {
    this.failures = failures;
  }

  // ─── Public API ─────────────────────────────────────────────────────────────

  /**
   * Build the full system prompt for a session.
   *
   * Reads workspace files from disk synchronously (they're local + small),
   * assembles sections in order, and respects the token budget.
   *
   * @param sessionKey   Used for runtime context block
   * @param channel      Channel name (e.g. "telegram") for context block
   * @param sessionManager  Used to read live token budget
   */
  async buildSystemPrompt(
    sessionKey: string,
    channel: string,
    sessionManager: SessionManager,
  ): Promise<string> {
    const budgetChars = Math.floor(
      this.config.contextWindow * SYSTEM_PROMPT_BUDGET_FRACTION * CHARS_PER_TOKEN,
    );

    const sections: string[] = [];
    let usedChars = 0;

    // ── 1. Base persona ────────────────────────────────────────────────────
    const basePersona = this.loadBasePersona();
    if (basePersona) {
      sections.push(basePersona);
      usedChars += basePersona.length;
    }

    // ── 2. Workspace context files ─────────────────────────────────────────
    for (const relPath of this.config.persona.contextFiles) {
      if (usedChars >= budgetChars) {
        console.warn(`[${SOURCE}] budget exhausted — skipping context file: ${relPath}`);
        break;
      }
      const content = this.readWorkspaceFile(relPath);
      if (content === null) continue;

      const section = this.wrapFileSection(relPath, content);
      const available = budgetChars - usedChars;
      if (section.length > available) {
        // Truncate to fit
        sections.push(section.slice(0, available));
        usedChars = budgetChars;
      } else {
        sections.push(section);
        usedChars += section.length;
      }
    }

    // ── 3. Memory context ──────────────────────────────────────────────────
    if (usedChars < budgetChars) {
      const memorySection = this.loadMemoryContext(sessionKey, budgetChars - usedChars);
      if (memorySection) {
        sections.push(memorySection);
        usedChars += memorySection.length;
      }
    }

    // ── 3b. Related session context ────────────────────────────────────────
    if (usedChars < budgetChars && this.config.persona.relatedSessions?.length) {
      const relatedSection = this.buildRelatedSessionContext(
        sessionKey, sessionManager, budgetChars - usedChars,
      );
      if (relatedSection) {
        sections.push(relatedSection);
        usedChars += relatedSection.length;
      }
    }

    // ── 4. Runtime context ─────────────────────────────────────────────────
    const runtimeBlock = this.buildRuntimeContext(sessionKey, channel, sessionManager);
    sections.push(runtimeBlock);

    return sections.join('\n\n');
  }

  /**
   * Build the system prompt as stratified cache tiers for Anthropic prompt caching.
   *
   * Tier assignment by edit frequency:
   * - STATIC: base persona (SOUL.md, IDENTITY.md) + tool schemas — almost never changes
   * - SEMI-STATIC: workspace context files (USER.md, AGENTS.md, TOOLS.md) + MEMORY.md — changes daily
   * - VOLATILE: daily memory logs + runtime context — changes every turn
   *
   * Providers that support caching (Anthropic) place cache_control breakpoints
   * on static and semi-static tiers. Volatile content is never cached.
   *
   * Order matters: static content goes first (longest matching prefix = best cache hit).
   */
  async buildSystemPromptTiered(
    sessionKey: string,
    channel: string,
    sessionManager: SessionManager,
    userMessage?: string,
  ): Promise<SystemPromptTier[]> {
    const budgetChars = Math.floor(
      this.config.contextWindow * SYSTEM_PROMPT_BUDGET_FRACTION * CHARS_PER_TOKEN,
    );

    const tiers: SystemPromptTier[] = [];
    let usedChars = 0;

    // ── STATIC TIER: Base persona (SOUL.md, IDENTITY.md) ───────────────────
    // These files almost never change between sessions
    const staticParts: string[] = [];
    const basePersona = this.loadBasePersona();
    if (basePersona) {
      staticParts.push(basePersona);
      usedChars += basePersona.length;
    }

    // Static context files: SOUL.md, IDENTITY.md (if in contextFiles)
    const staticFiles = new Set(['SOUL.md', 'IDENTITY.md']);
    for (const relPath of this.config.persona.contextFiles) {
      if (!staticFiles.has(relPath)) continue;
      if (usedChars >= budgetChars) break;
      const content = this.readWorkspaceFile(relPath);
      if (content === null) continue;
      const section = this.wrapFileSection(relPath, content);
      staticParts.push(section);
      usedChars += section.length;
    }

    if (staticParts.length > 0) {
      tiers.push({ tier: 'static', text: staticParts.join('\n\n') });
    }

    // ── SEMI-STATIC TIER: Workspace files + MEMORY.md ──────────────────────
    // Changes daily or less frequently
    const semiStaticParts: string[] = [];

    // Remaining context files (USER.md, AGENTS.md, TOOLS.md, etc.)
    for (const relPath of this.config.persona.contextFiles) {
      if (staticFiles.has(relPath)) continue; // already in static tier
      if (usedChars >= budgetChars) break;
      const content = this.readWorkspaceFile(relPath);
      if (content === null) continue;
      const section = this.wrapFileSection(relPath, content);
      const available = budgetChars - usedChars;
      if (section.length > available) {
        semiStaticParts.push(section.slice(0, available));
        usedChars = budgetChars;
      } else {
        semiStaticParts.push(section);
        usedChars += section.length;
      }
    }

    // MEMORY.md (long-term curated memory)
    if (this.config.persona.longTermMemory && usedChars < budgetChars) {
      const memContent = this.readWorkspaceFile('MEMORY.md');
      if (memContent) {
        const capped = memContent.slice(0, MEMORY_MD_CHAR_CAP);
        const section = this.wrapFileSection('MEMORY.md', capped);
        if (section.length <= budgetChars - usedChars) {
          semiStaticParts.push(section);
          usedChars += section.length;
        }
      }
    }

    // Always-loaded skills (semi-static — they don't change per-message)
    const alwaysSkillIds = new Set<string>();
    if (this.skillLoader && usedChars < budgetChars) {
      for (const skill of this.skillLoader.getAlwaysLoadedSkills()) {
        if (usedChars >= budgetChars) break;
        const section = `## Skill: ${skill.id}\n${skill.description}\n\n${skill.content}`;
        const available = budgetChars - usedChars;
        if (section.length <= available) {
          semiStaticParts.push(section);
          usedChars += section.length;
          alwaysSkillIds.add(skill.id);
        }
      }
    }

    if (semiStaticParts.length > 0) {
      tiers.push({ tier: 'semi-static', text: semiStaticParts.join('\n\n') });
    }

    // ── VOLATILE TIER: Daily logs + runtime context ────────────────────────
    // Changes every turn — never cached
    const volatileParts: string[] = [];

    // Daily memory files
    if (usedChars < budgetChars) {
      const memoryFiles = this.resolveMemoryFiles(sessionKey);
      for (const relPath of memoryFiles) {
        if (usedChars >= budgetChars) break;
        const content = this.readWorkspaceFile(relPath);
        if (!content) continue;
        const section = this.wrapFileSection(relPath, content);
        const available = budgetChars - usedChars;
        if (section.length <= available) {
          volatileParts.push(section);
          usedChars += section.length;
        } else {
          volatileParts.push(section.slice(0, available));
          usedChars = budgetChars;
        }
      }
    }

    // Related session context
    if (usedChars < budgetChars && this.config.persona.relatedSessions?.length) {
      const relatedSection = this.buildRelatedSessionContext(
        sessionKey, sessionManager, budgetChars - usedChars,
      );
      if (relatedSection) {
        volatileParts.push(relatedSection);
        usedChars += relatedSection.length;
      }
    }

    // Skill context (on-mention — matched against latest user message)
    if (usedChars < budgetChars && this.skillLoader && userMessage) {
      const mentionSkills = this.skillLoader.getContextForMessage(userMessage)
        .filter((s) => !alwaysSkillIds.has(s.id)); // don't duplicate always-loaded
      for (const skill of mentionSkills) {
        if (usedChars >= budgetChars) break;
        const section = `## Skill: ${skill.id}\n${skill.description}\n\n${skill.content}`;
        const available = budgetChars - usedChars;
        if (section.length <= available) {
          volatileParts.push(section);
          usedChars += section.length;
        }
      }
    }

    // Runtime context (always included)
    const runtimeBlock = this.buildRuntimeContext(sessionKey, channel, sessionManager);
    volatileParts.push(runtimeBlock);

    if (volatileParts.length > 0) {
      tiers.push({ tier: 'volatile', text: volatileParts.join('\n\n') });
    }

    return tiers;
  }

  /**
   * Build the runtime context block injected at the end of every system prompt.
   * Always included regardless of token budget (it's small and critical).
   */
  buildRuntimeContext(
    sessionKey: string,
    channel: string,
    sessionManager: SessionManager,
  ): string {
    const now = new Date();
    const dateStr = now.toLocaleString('en-US', {
      timeZone: 'America/New_York',
      weekday: 'long',
      year: 'numeric',
      month: 'long',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      timeZoneName: 'short',
    });

    const budget = sessionManager.getTokenBudget(sessionKey);
    const systemBudget = Math.floor(this.config.contextWindow * SYSTEM_PROMPT_BUDGET_FRACTION);

    const lines = [
      '## Runtime',
      `Runtime: eta | model=${this.config.model} | session=${sessionKey} | channel=${channel}`,
      `Time: ${dateStr}`,
      `Token budget: ${budget.used} used / ${budget.limit} total | system prompt budget: ${systemBudget} tokens`,
    ];

    // ── Temporal context — session age, last activity, boot count ──────────
    const temporal = this.buildTemporalContext(sessionKey, sessionManager, now);
    if (temporal) {
      lines.push(temporal);
    }

    // Surface model fallback if active — critical for agent awareness
    const fallback = this.modelRouter?.getLastFallback();
    if (fallback) {
      lines.push('');
      lines.push(`⚠️ **MODEL FALLBACK ACTIVE**: Requested '${fallback.requested}' but using '${fallback.actual}'`);
      lines.push(`   Reason: ${fallback.reason}`);
    }

    // Surface channel failures so the agent can investigate and recover
    if (this.failures.length > 0) {
      lines.push('');
      lines.push('⚠️ **Channel failures at boot** — investigate and use channel_restart to recover:');
      for (const f of this.failures) {
        lines.push(`- **${f.channelId}** failed: ${f.error}`);
      }
    }

    return lines.join('\n');
  }

  /**
   * Estimate the system prompt overhead in tokens.
   *
   * This measures the total size of system prompt tiers (all context files,
   * memory, runtime block) using the chars/4 heuristic. The result is used
   * by the compactor to set an overhead-aware preservation budget.
   *
   * This is a HEURISTIC — the real token count will be higher (chars/4
   * underestimates by ~30-40%). The compactor should treat this as a floor
   * estimate and add margin.
   *
   * @param tiers  The system prompt tiers from buildSystemPromptTiered()
   */
  estimateOverheadTokens(tiers: SystemPromptTier[]): number {
    let totalChars = 0;
    for (const tier of tiers) {
      totalChars += tier.text.length;
    }
    // chars/4 heuristic, then multiply by 1.4 to compensate for known
    // underestimation. Better to overestimate overhead (preserve fewer messages)
    // than underestimate (and trigger re-compaction loops).
    return Math.ceil((totalChars / CHARS_PER_TOKEN) * 1.4);
  }

  // ─── Related Sessions ───────────────────────────────────────────────────────

  /**
   * Build a context block from related sessions' recent messages.
   *
   * Only includes user and assistant messages that have text content.
   * Tool calls, tool results, and system messages are skipped — the agent
   * already has its own tool history, and related session tool spam would
   * bloat the context without adding value.
   *
   * @param currentSessionKey  The session we're building context for (excluded from related)
   * @param sessionManager     Session manager to read histories from
   * @param availableChars     Remaining character budget
   */
  private buildRelatedSessionContext(
    currentSessionKey: string,
    sessionManager: SessionManager,
    availableChars: number,
  ): string | null {
    const related = this.config.persona.relatedSessions;
    if (!related?.length) return null;

    const blocks: string[] = [];
    let remaining = availableChars;

    for (const rel of related) {
      // Don't inject a session into itself
      if (rel.sessionKey === currentSessionKey) continue;

      const lastN = rel.lastN ?? 10;
      // Get more messages than needed since we'll filter out tool/system messages
      const rawHistory = sessionManager.getHistory(rel.sessionKey, lastN * 3);
      if (rawHistory.length === 0) continue;

      // Filter to user/assistant messages with text content
      const textMessages = rawHistory.filter((msg: SessionMessage) => {
        if (msg.role !== 'user' && msg.role !== 'assistant') return false;
        // Skip assistant messages that are only tool calls (no text)
        if (msg.role === 'assistant' && msg.toolCalls?.length && !this.messageText(msg)) return false;
        return !!this.messageText(msg);
      });

      // Take the last N after filtering
      const selected = textMessages.slice(-lastN);
      if (selected.length === 0) continue;

      // Format as a readable digest
      const lines: string[] = [`## Related: ${rel.label} (${rel.sessionKey})`];
      lines.push(`*Last ${selected.length} messages:*\n`);

      for (const msg of selected) {
        const text = this.messageText(msg);
        if (!text) continue;
        const time = new Date(msg.timestamp).toLocaleTimeString('en-US', {
          timeZone: 'America/New_York',
          hour: '2-digit',
          minute: '2-digit',
        });
        const role = msg.role === 'user' ? '👤' : '🤖';
        // Truncate very long individual messages to keep the digest lean
        const truncated = text.length > 500 ? text.slice(0, 497) + '...' : text;
        lines.push(`${role} [${time}] ${truncated}`);
      }

      const block = lines.join('\n');
      if (block.length <= remaining) {
        blocks.push(block);
        remaining -= block.length;
      } else if (remaining > 200) {
        // Partial fit — truncate
        blocks.push(block.slice(0, remaining));
        remaining = 0;
        break;
      }
    }

    if (blocks.length === 0) return null;
    return blocks.join('\n\n');
  }

  /**
   * Extract the text content from a SessionMessage, handling both
   * string content and ContentPart[] (multi-modal) content.
   */
  private messageText(msg: SessionMessage): string {
    if (typeof msg.content === 'string') return msg.content;
    if (Array.isArray(msg.content)) {
      // ContentPart[] — extract text parts
      return msg.content
        .filter((p: { type: string }) => p.type === 'text')
        .map((p: { text?: string }) => p.text ?? '')
        .join('');
    }
    return '';
  }

  // ─── Temporal Context ────────────────────────────────────────────────────────

  /** Path to the boot counter file (persists across sessions/restarts) */
  private get bootCounterPath(): string {
    return path.join(path.dirname(this.config.workspaceDir), 'sessions', '.boot-counter.json');
  }

  /**
   * Read and increment the boot counter for a session key.
   * Returns the current count (after increment).
   *
   * Counter file format: { "session:key": number, ... }
   * Incremented once per process boot via a Set guard (not per prompt build).
   */
  private static readonly bootCountedSessions = new Set<string>();

  private getBootCount(sessionKey: string): number {
    const counterPath = this.bootCounterPath;
    let counters: Record<string, number> = {};

    try {
      const raw = fs.readFileSync(counterPath, 'utf-8');
      counters = JSON.parse(raw) as Record<string, number>;
    } catch {
      // File doesn't exist yet or is corrupt — start fresh
    }

    const current = counters[sessionKey] ?? 0;

    // Increment once per process lifecycle (not per prompt build)
    if (!ContextBuilder.bootCountedSessions.has(sessionKey)) {
      ContextBuilder.bootCountedSessions.add(sessionKey);
      counters[sessionKey] = current + 1;
      try {
        fs.writeFileSync(counterPath, JSON.stringify(counters, null, 2), 'utf-8');
      } catch (err) {
        console.warn(`[${SOURCE}] failed to write boot counter: ${String(err)}`);
      }
      return current + 1;
    }

    return counters[sessionKey] ?? current;
  }

  /**
   * Format a duration in milliseconds to a human-friendly string.
   * e.g. "2h 15m" or "3d 4h" or "45m" or "< 1m"
   */
  private formatDuration(ms: number): string {
    if (ms < 60_000) return '< 1m';
    const minutes = Math.floor(ms / 60_000);
    const hours = Math.floor(minutes / 60);
    const days = Math.floor(hours / 24);

    if (days > 0) {
      const remainHours = hours % 24;
      return remainHours > 0 ? `${days}d ${remainHours}h` : `${days}d`;
    }
    if (hours > 0) {
      const remainMin = minutes % 60;
      return remainMin > 0 ? `${hours}h ${remainMin}m` : `${hours}h`;
    }
    return `${minutes}m`;
  }

  /**
   * Build temporal context: session age, time since last activity, boot count.
   * Returns a compact string for injection into the runtime block, or null.
   */
  private buildTemporalContext(
    sessionKey: string,
    sessionManager: SessionManager,
    now: Date,
  ): string | null {
    // Read session history to get first and last message timestamps
    const history = sessionManager.getHistory(sessionKey);
    if (history.length === 0) {
      // Brand new session — just show boot count
      const bootCount = this.getBootCount(sessionKey);
      return `Session: #${bootCount} (new session)`;
    }

    const firstMsg = history[0];
    const lastMsg = history[history.length - 1];
    const nowMs = now.getTime();

    const sessionAge = nowMs - firstMsg.timestamp;
    const sinceLastMessage = nowMs - lastMsg.timestamp;
    const bootCount = this.getBootCount(sessionKey);
    const messageCount = history.length;

    const parts = [`Session: #${bootCount}`];

    // Session age (how long since the first message in this session)
    parts.push(`age=${this.formatDuration(sessionAge)}`);

    // Time since last message (helps orient after gaps)
    if (sinceLastMessage > 60_000) { // Only show if > 1 minute
      parts.push(`last activity=${this.formatDuration(sinceLastMessage)} ago`);
    }

    // Message count in current session
    parts.push(`${messageCount} messages`);

    return parts.join(' | ');
  }

  // ─── Private Helpers ────────────────────────────────────────────────────────

  /**
   * Load the base persona text.
   * If basePrompt looks like a file path (.md or .txt extension), read it from disk.
   * Otherwise treat it as a literal string.
   */
  private loadBasePersona(): string | null {
    const base = this.config.persona.basePrompt;
    if (!base) return null;

    if (base.endsWith('.md') || base.endsWith('.txt')) {
      return this.readWorkspaceFile(base);
    }

    return base;
  }

  /**
   * Assemble the memory context section.
   * Includes MEMORY.md (if longTermMemory=true) and daily log files.
   *
   * @param availableChars Remaining character budget
   */
  private loadMemoryContext(sessionKey: string, availableChars: number): string | null {
    const parts: string[] = [];
    let remaining = availableChars;

    // MEMORY.md — long-term curated memory (main sessions only)
    if (this.config.persona.longTermMemory) {
      const memContent = this.readWorkspaceFile('MEMORY.md');
      if (memContent) {
        // Hard cap at MEMORY_MD_CHAR_CAP
        const capped = memContent.slice(0, MEMORY_MD_CHAR_CAP);
        const section = this.wrapFileSection('MEMORY.md', capped);
        if (section.length <= remaining) {
          parts.push(section);
          remaining -= section.length;
        }
      }
    }

    // Daily log files
    const memoryFiles = this.resolveMemoryFiles(sessionKey);
    for (const relPath of memoryFiles) {
      if (remaining <= 0) break;
      const content = this.readWorkspaceFile(relPath);
      if (!content) continue;
      const section = this.wrapFileSection(relPath, content);
      if (section.length <= remaining) {
        parts.push(section);
        remaining -= section.length;
      } else {
        parts.push(section.slice(0, remaining));
        remaining = 0;
      }
    }

    if (parts.length === 0) return null;
    return parts.join('\n\n');
  }

  /**
   * Resolve which daily memory files to include.
   * "auto" → today + yesterday under memory/YYYY-MM-DD.md
   * string[] → literal list
   */
  private resolveMemoryFiles(_sessionKey: string): string[] {
    const { memoryFiles } = this.config.persona;

    if (memoryFiles !== 'auto' && memoryFiles !== 'today') {
      return memoryFiles;
    }

    const files: string[] = [];
    const now = new Date();

    // Today in America/New_York
    const todayStr = now.toLocaleDateString('en-CA', { timeZone: 'America/New_York' });
    files.push(`memory/${todayStr}.md`);

    // "auto" also includes yesterday
    if (memoryFiles === 'auto') {
      const yesterday = new Date(now);
      yesterday.setDate(yesterday.getDate() - 1);
      const yesterdayStr = yesterday.toLocaleDateString('en-CA', { timeZone: 'America/New_York' });
      files.push(`memory/${yesterdayStr}.md`);
    }

    return files;
  }

  /**
   * Read a file from workspaceDir.
   * Returns null (with a warning) if the file doesn't exist or can't be read.
   * Never throws — missing files are gracefully skipped.
   */
  private readWorkspaceFile(relPath: string): string | null {
    const absPath = path.resolve(this.config.workspaceDir, relPath);
    try {
      return fs.readFileSync(absPath, 'utf-8');
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'ENOENT') {
        // Missing files are expected (e.g. MEMORY.md before first session)
        console.warn(`[${SOURCE}] workspace file not found (skipping): ${absPath}`);
      } else {
        console.warn(`[${SOURCE}] failed to read workspace file: ${absPath} — ${String(err)}`);
      }
      return null;
    }
  }

  /**
   * Wrap a file's content in a labelled section for the system prompt.
   * Mirrors the format used by OpenClaw's workspace injection.
   */
  private wrapFileSection(relPath: string, content: string): string {
    return `## ${relPath}\n${content.trim()}`;
  }
}
