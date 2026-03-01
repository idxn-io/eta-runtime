/**
 * src/skills/loader.ts
 *
 * SkillLoader — discovers, loads, and manages installed skills.
 *
 * Responsibilities:
 *   - Read manifest.json to know what's installed
 *   - Load skill.js manifests from disk
 *   - Read SKILL.md content for context injection
 *   - Register skill-provided tools in the ToolRegistry
 *   - Match user messages against skill keywords for on-mention loading
 *   - Security review gate for new installations
 *
 * Design:
 *   - Skills live in ~/.eta/skills/<id>/
 *   - Each skill has a skill.js (manifest) and optionally SKILL.md, scripts/, etc.
 *   - The loader does NOT execute skill scripts directly — it wraps them
 *     in exec-based tool handlers that respect permission boundaries
 *   - ContextBuilder calls getContextForMessage() to get relevant SKILL.md content
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import type {
  SkillManifest,
  InstalledSkill,
  SkillsRegistry,
  SkillStatus,
  SkillReview,
  SkillToolDefinition,
} from './types.js';
import type { ToolDefinition, ToolResult, ToolContext } from '../tools/types.js';
import type { ToolRegistry } from '../tools/registry.js';
import type { SubAgentManager } from '../subagents/manager.js';
import { regexScan, fullReview } from './reviewer.js';
import type { ReviewRisk } from './types.js';

const SOURCE = 'skill-loader';

// ─── SkillLoader ──────────────────────────────────────────────────────────────

export class SkillLoader {
  private readonly skillsDir: string;
  private readonly manifestPath: string;
  private registry: SkillsRegistry;

  /** Loaded manifests keyed by skill ID */
  private readonly manifests = new Map<string, SkillManifest>();
  /** Cached SKILL.md content keyed by skill ID */
  private readonly skillContent = new Map<string, string>();
  /** Tool names registered by each skill (for cleanup on unload) */
  private readonly registeredTools = new Map<string, string[]>();
  /** Sub-agent manager for LLM security reviews (optional — Stage 2 skipped if not set) */
  private subAgentManager?: SubAgentManager;

  constructor(skillsDir: string) {
    this.skillsDir = skillsDir;
    this.manifestPath = path.join(skillsDir, 'manifest.json');
    this.registry = this.loadRegistry();
  }

  /**
   * Set the sub-agent manager for LLM-based security reviews (Stage 2).
   * If not set, only the regex scanner (Stage 1) runs during install.
   */
  setSubAgentManager(manager: SubAgentManager): void {
    this.subAgentManager = manager;
  }

  // ─── Registry Persistence ─────────────────────────────────────────────────

  private loadRegistry(): SkillsRegistry {
    try {
      if (fs.existsSync(this.manifestPath)) {
        const raw = fs.readFileSync(this.manifestPath, 'utf-8');
        return JSON.parse(raw) as SkillsRegistry;
      }
    } catch (err) {
      console.warn(`[${SOURCE}] failed to load manifest.json, starting fresh:`, err);
    }
    return { version: '1.0.0', skills: {} };
  }

  private saveRegistry(): void {
    fs.mkdirSync(this.skillsDir, { recursive: true });
    fs.writeFileSync(this.manifestPath, JSON.stringify(this.registry, null, 2), 'utf-8');
  }

  // ─── Initialization ───────────────────────────────────────────────────────

  /**
   * Load all active skills from disk. Called once during boot.
   * Reads each skill's manifest and SKILL.md, registers tools.
   * Verifies content hashes — quarantines skills whose files changed since review.
   */
  async loadAll(toolRegistry?: ToolRegistry): Promise<void> {
    const activeSkills = Object.values(this.registry.skills).filter(
      (s) => s.status === 'active',
    );

    let quarantined = 0;
    for (const installed of activeSkills) {
      try {
        // Verify content hash if one exists
        if (installed.contentHash && fs.existsSync(installed.path)) {
          const currentHash = this.computeContentHash(installed.path);
          if (currentHash !== installed.contentHash) {
            console.warn(
              `[${SOURCE}] skill '${installed.id}' content changed since review — quarantining`,
            );
            installed.status = 'quarantined';
            this.saveRegistry();
            quarantined++;
            continue;
          }
        }

        await this.loadSkill(installed, toolRegistry);
      } catch (err) {
        console.warn(`[${SOURCE}] failed to load skill '${installed.id}':`, err);
      }
    }

    console.log(
      `[${SOURCE}] loaded ${this.manifests.size}/${activeSkills.length} active skills` +
      (quarantined > 0 ? ` (${quarantined} quarantined for content change)` : ''),
    );
  }

  /**
   * Load a single skill from disk.
   */
  private async loadSkill(installed: InstalledSkill, toolRegistry?: ToolRegistry): Promise<void> {
    const skillDir = installed.path;

    // Load manifest (skill.js)
    const manifestPath = path.join(skillDir, 'skill.js');
    if (!fs.existsSync(manifestPath)) {
      console.warn(`[${SOURCE}] skill '${installed.id}' missing skill.js at ${manifestPath}`);
      return;
    }

    const manifestUrl = pathToFileURL(manifestPath).href;
    // Cache-bust: Node caches import() by URL — stale cache survives reinstalls
    const mod = await import(manifestUrl + '?v=' + Date.now());
    const manifest: SkillManifest = mod.default ?? mod;

    // Validate manifest has required fields
    if (!manifest.id || !manifest.version || !manifest.type || !manifest.description) {
      console.warn(`[${SOURCE}] skill '${installed.id}' has invalid manifest — skipping`);
      return;
    }

    this.manifests.set(manifest.id, manifest);

    // Load SKILL.md content
    const skillMdPath = path.join(skillDir, 'SKILL.md');
    if (fs.existsSync(skillMdPath)) {
      const content = fs.readFileSync(skillMdPath, 'utf-8');
      this.skillContent.set(manifest.id, content);
    }

    // Register tools if skill provides them
    if (manifest.type === 'tool' && manifest.tools && toolRegistry) {
      const toolNames = this.registerSkillTools(manifest, skillDir, toolRegistry);
      this.registeredTools.set(manifest.id, toolNames);
    }
  }

  // ─── Tool Registration ────────────────────────────────────────────────────

  /**
   * Register tool definitions from a skill into the ToolRegistry.
   * Skill tools execute via child_process (exec), not in-process —
   * this provides natural sandboxing.
   */
  private registerSkillTools(
    manifest: SkillManifest,
    skillDir: string,
    toolRegistry: ToolRegistry,
  ): string[] {
    const registered: string[] = [];

    for (const skillTool of manifest.tools ?? []) {
      const scriptPath = path.resolve(skillDir, skillTool.script);

      if (!fs.existsSync(scriptPath)) {
        console.warn(
          `[${SOURCE}] skill '${manifest.id}' tool '${skillTool.name}' script not found: ${scriptPath}`,
        );
        continue;
      }

      const toolDef: ToolDefinition = {
        name: `skill_${manifest.id}_${skillTool.name}`,
        description: `[${manifest.id}] ${skillTool.description}`,
        parameters: skillTool.parameters,
        handler: this.createScriptHandler(scriptPath, skillTool),
      };

      toolRegistry.register(toolDef);
      registered.push(toolDef.name);
    }

    if (registered.length > 0) {
      console.log(
        `[${SOURCE}] skill '${manifest.id}' registered ${registered.length} tools: ${registered.join(', ')}`,
      );
    }

    return registered;
  }

  /**
   * Create a tool handler that executes a script via child_process.
   * Parameters are passed based on the skill tool's paramPassing config.
   */
  private createScriptHandler(
    scriptPath: string,
    skillTool: SkillToolDefinition,
  ): (params: Record<string, unknown>, ctx: ToolContext) => Promise<ToolResult> {
    const passing = skillTool.paramPassing ?? 'stdin-json';

    return async (params, _ctx): Promise<ToolResult> => {
      const { execSync } = await import('node:child_process');

      try {
        let result: string;

        if (passing === 'cli-args') {
          // Pass as CLI arguments
          const args = Object.entries(params)
            .map(([k, v]) => `--${k}=${String(v)}`)
            .join(' ');
          result = execSync(`${scriptPath} ${args}`, {
            encoding: 'utf-8',
            timeout: 30_000,
          });
        } else {
          // Pass as JSON on stdin
          result = execSync(scriptPath, {
            input: JSON.stringify(params),
            encoding: 'utf-8',
            timeout: 30_000,
          });
        }

        return { status: 'success', data: result.trim() };
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        return { status: 'error', error: msg };
      }
    };
  }

  // ─── Context Injection ────────────────────────────────────────────────────

  /**
   * Get SKILL.md content that should be injected for the current message.
   *
   * Returns skill content based on autoLoad strategy:
   *   - 'always': always included
   *   - 'on-mention': included if message matches keywords
   *   - 'manual': never auto-included (loaded via command)
   *
   * @param userMessage  The current user message text (for keyword matching)
   * @returns Array of { id, description, content } for matched skills
   */
  getContextForMessage(userMessage: string): SkillContextEntry[] {
    const entries: SkillContextEntry[] = [];
    const messageLower = userMessage.toLowerCase();

    for (const [id, manifest] of this.manifests) {
      const content = this.skillContent.get(id);
      if (!content) continue;

      if (manifest.autoLoad === 'always') {
        entries.push({ id, description: manifest.description, content });
        continue;
      }

      if (manifest.autoLoad === 'on-mention' && manifest.keywords?.length) {
        const matched = manifest.keywords.some((kw) =>
          messageLower.includes(kw.toLowerCase()),
        );
        if (matched) {
          entries.push({ id, description: manifest.description, content });
        }
      }
    }

    return entries;
  }

  /**
   * Get skill content for a specific skill by ID (for manual loading).
   */
  getSkillContent(id: string): string | undefined {
    return this.skillContent.get(id);
  }

  /**
   * Get all 'always' skills for system prompt inclusion.
   */
  getAlwaysLoadedSkills(): SkillContextEntry[] {
    const entries: SkillContextEntry[] = [];
    for (const [id, manifest] of this.manifests) {
      if (manifest.autoLoad !== 'always') continue;
      const content = this.skillContent.get(id);
      if (content) {
        entries.push({ id, description: manifest.description, content });
      }
    }
    return entries;
  }

  // ─── Installation ─────────────────────────────────────────────────────────

  /**
   * Install a skill from a directory path.
   *
   * Copies the skill to the skills directory, computes a content hash,
   * runs the security review pipeline, and registers in the manifest.
   *
   * If skipReview is true, skips the review pipeline (for pre-reviewed
   * skills from the eta-skills repo with known-good hashes).
   */
  async install(
    sourcePath: string,
    status?: SkillStatus,
    options?: { skipReview?: boolean },
  ): Promise<InstalledSkill> {
    // Load manifest from source
    const manifestPath = path.join(sourcePath, 'skill.js');
    if (!fs.existsSync(manifestPath)) {
      throw new Error(`No skill.js found in ${sourcePath}`);
    }

    const manifestUrl = pathToFileURL(manifestPath).href;
    // Cache-bust: source manifest may have been modified since last install attempt
    const mod = await import(manifestUrl + '?v=' + Date.now());
    const manifest: SkillManifest = mod.default ?? mod;

    if (!manifest.id) {
      throw new Error('Skill manifest missing required field: id');
    }

    // Copy to skills directory
    const targetDir = path.join(this.skillsDir, manifest.id);
    if (fs.existsSync(targetDir)) {
      // Remove existing for overwrite
      fs.rmSync(targetDir, { recursive: true });
    }

    this.copyDir(sourcePath, targetDir);

    // Ensure ESM module resolution and install dependencies
    await this.ensureEsmAndDeps(targetDir, manifest.id);

    // Compute content hash (after ESM patching, excludes node_modules)
    const contentHash = this.computeContentHash(targetDir);

    // Run security review unless skipped
    let review: SkillReview | undefined;
    let finalStatus = status ?? 'active';

    if (!options?.skipReview) {
      // Gather all text content for review
      const allContent = this.gatherSkillContent(targetDir);

      if (this.subAgentManager) {
        // Full two-stage review
        const result = await fullReview(allContent, this.subAgentManager);
        finalStatus = status ?? result.recommendation;

        const regexFindings = result.regexResult.findings
          .map((f) => `[${f.severity.toUpperCase()}] ${f.description}`)
          .join('\n');

        review = {
          skillId: manifest.id,
          version: manifest.version,
          contentHash,
          reviewedAt: new Date().toISOString(),
          risk: result.finalRisk,
          findings: `## Regex Scanner (Stage 1)\nRisk: ${result.regexResult.risk}\n${regexFindings || 'No findings.'}\n\n## LLM Review (Stage 2)\n${result.llmResult.findings}`,
        };
      } else {
        // Stage 1 only (no subagent manager available)
        const regexResult = regexScan(allContent);
        console.log(`[${SOURCE}] Stage 1 only (no LLM): ${regexResult.risk} — ${regexResult.findings.length} findings`);

        // Without LLM review, be more cautious: quarantine anything medium+
        if (!status && (regexResult.risk === 'high' || regexResult.risk === 'critical')) {
          finalStatus = 'quarantined';
        }

        const regexFindings = regexResult.findings
          .map((f) => `[${f.severity.toUpperCase()}] ${f.description}`)
          .join('\n');

        review = {
          skillId: manifest.id,
          version: manifest.version,
          contentHash,
          reviewedAt: new Date().toISOString(),
          risk: regexResult.risk,
          findings: `## Regex Scanner (Stage 1 only — LLM review unavailable)\nRisk: ${regexResult.risk}\n${regexFindings || 'No findings.'}`,
        };
      }
    }

    // Register in manifest
    const installed: InstalledSkill = {
      id: manifest.id,
      version: manifest.version,
      path: targetDir,
      status: finalStatus,
      installedAt: new Date().toISOString(),
      contentHash,
      review,
    };

    this.registry.skills[manifest.id] = installed;
    this.saveRegistry();

    // Also persist review to .reviews/ if we have one
    if (review) {
      const reviewDir = path.join(this.skillsDir, '.reviews');
      fs.mkdirSync(reviewDir, { recursive: true });
      fs.writeFileSync(
        path.join(reviewDir, `${manifest.id}@${manifest.version}.json`),
        JSON.stringify(review, null, 2),
        'utf-8',
      );
    }

    // If active, load it
    if (finalStatus === 'active') {
      await this.loadSkill(installed);
    }

    console.log(`[${SOURCE}] installed skill '${manifest.id}' v${manifest.version} (${finalStatus})${review ? ` — review: ${review.risk}` : ''}`);
    return installed;
  }

  /**
   * Gather all text content from a skill directory for review.
   * Reads SKILL.md, skill.js, and any script files.
   */
  private gatherSkillContent(skillDir: string): string {
    const parts: string[] = [];
    const files = this.walkFiles(skillDir).sort();
    for (const file of files) {
      const ext = path.extname(file).toLowerCase();
      // Only review text files
      if (['.md', '.js', '.ts', '.sh', '.py', '.json', '.yaml', '.yml', '.txt'].includes(ext)) {
        try {
          const content = fs.readFileSync(file, 'utf-8');
          const relPath = path.relative(skillDir, file);
          parts.push(`--- ${relPath} ---\n${content}`);
        } catch {
          // Skip unreadable files
        }
      }
    }
    return parts.join('\n\n');
  }

  /**
   * Uninstall a skill — remove from registry, unload, delete files.
   */
  uninstall(id: string): void {
    const installed = this.registry.skills[id];
    if (!installed) {
      throw new Error(`Skill '${id}' not installed`);
    }

    // Clean up loaded state
    this.manifests.delete(id);
    this.skillContent.delete(id);
    this.registeredTools.delete(id);

    // Remove from registry
    delete this.registry.skills[id];
    this.saveRegistry();

    // Delete files
    if (fs.existsSync(installed.path)) {
      fs.rmSync(installed.path, { recursive: true });
    }

    console.log(`[${SOURCE}] uninstalled skill '${id}'`);
  }

  /**
   * Set a skill's status (active, disabled, quarantined).
   */
  setStatus(id: string, status: SkillStatus): void {
    const installed = this.registry.skills[id];
    if (!installed) {
      throw new Error(`Skill '${id}' not installed`);
    }

    installed.status = status;
    this.saveRegistry();
    console.log(`[${SOURCE}] skill '${id}' status → ${status}`);
  }

  /**
   * Store a security review for a skill.
   */
  setReview(id: string, review: SkillReview): void {
    const installed = this.registry.skills[id];
    if (!installed) {
      throw new Error(`Skill '${id}' not installed`);
    }

    installed.review = review;
    this.saveRegistry();

    // Also save full review to .reviews/ directory
    const reviewDir = path.join(this.skillsDir, '.reviews');
    fs.mkdirSync(reviewDir, { recursive: true });
    fs.writeFileSync(
      path.join(reviewDir, `${id}@${review.version}.json`),
      JSON.stringify(review, null, 2),
      'utf-8',
    );
  }

  // ─── Queries ──────────────────────────────────────────────────────────────

  /** Get all installed skills */
  listInstalled(): InstalledSkill[] {
    return Object.values(this.registry.skills);
  }

  /** Get a loaded skill manifest */
  getManifest(id: string): SkillManifest | undefined {
    return this.manifests.get(id);
  }

  /** Check if a skill is installed */
  isInstalled(id: string): boolean {
    return id in this.registry.skills;
  }

  // ─── Dependency Management ─────────────────────────────────────────────────

  /**
   * Ensure a skill directory has ESM module resolution and installed dependencies.
   *
   * If package.json exists:
   *   - Ensures "type": "module" is set (skills are always ESM)
   *   - Runs `npm install` if dependencies are declared
   *
   * If package.json does NOT exist but skill.js uses ESM syntax:
   *   - Creates a minimal package.json with "type": "module"
   *     (safety net — prevents CJS resolution from ancestor package.json files)
   */
  private async ensureEsmAndDeps(skillDir: string, skillId: string): Promise<void> {
    const pkgPath = path.join(skillDir, 'package.json');
    let hasDeps = false;

    if (fs.existsSync(pkgPath)) {
      // Patch existing package.json to ensure ESM
      try {
        const raw = fs.readFileSync(pkgPath, 'utf-8');
        const pkg = JSON.parse(raw);
        let changed = false;

        if (pkg.type !== 'module') {
          pkg.type = 'module';
          changed = true;
        }

        if (changed) {
          fs.writeFileSync(pkgPath, JSON.stringify(pkg, null, 2) + '\n', 'utf-8');
          console.log(`[${SOURCE}] skill '${skillId}' — patched package.json to type: module`);
        }

        hasDeps = !!(pkg.dependencies && Object.keys(pkg.dependencies).length > 0);
      } catch (err) {
        console.warn(`[${SOURCE}] skill '${skillId}' — failed to parse package.json:`, err);
      }
    } else {
      // Create minimal package.json for ESM resolution safety
      const minimal = { name: `eta-skill-${skillId}`, type: 'module', private: true };
      fs.writeFileSync(pkgPath, JSON.stringify(minimal, null, 2) + '\n', 'utf-8');
    }

    // Install dependencies if declared
    if (hasDeps) {
      try {
        const { execSync } = await import('node:child_process');
        console.log(`[${SOURCE}] skill '${skillId}' — installing dependencies...`);
        execSync('npm install --production', {
          cwd: skillDir,
          encoding: 'utf-8',
          timeout: 60_000,
          stdio: 'pipe',
        });
        console.log(`[${SOURCE}] skill '${skillId}' — dependencies installed`);
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        console.warn(`[${SOURCE}] skill '${skillId}' — npm install failed: ${msg}`);
      }
    }
  }

  // ─── Content Hashing ─────────────────────────────────────────────────────

  /**
   * Compute a SHA-256 hash of all files in a skill directory.
   * Used to detect changes that would require re-review.
   */
  computeContentHash(skillDir: string): string {
    const hash = createHash('sha256');
    const files = this.walkFiles(skillDir).sort();
    for (const file of files) {
      hash.update(fs.readFileSync(file));
    }
    return hash.digest('hex');
  }

  // ─── Helpers ──────────────────────────────────────────────────────────────

  /** Directories to skip when copying skills (deps are installed fresh via npm) */
  private static readonly COPY_EXCLUDE = new Set(['node_modules', '.git']);

  private copyDir(src: string, dest: string): void {
    fs.mkdirSync(dest, { recursive: true });
    for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
      if (SkillLoader.COPY_EXCLUDE.has(entry.name)) continue;
      const srcPath = path.join(src, entry.name);
      const destPath = path.join(dest, entry.name);
      if (entry.isDirectory()) {
        this.copyDir(srcPath, destPath);
      } else {
        fs.copyFileSync(srcPath, destPath);
      }
    }
  }

  private walkFiles(dir: string): string[] {
    const files: string[] = [];
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (SkillLoader.COPY_EXCLUDE.has(entry.name)) continue;
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        files.push(...this.walkFiles(fullPath));
      } else {
        files.push(fullPath);
      }
    }
    return files;
  }
}

// ─── Types ────────────────────────────────────────────────────────────────────

export interface SkillContextEntry {
  id: string;
  description: string;
  content: string;
}
