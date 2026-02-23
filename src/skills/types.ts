/**
 * src/skills/types.ts
 *
 * Type definitions for the Eta skills system.
 *
 * Skills are knowledge + capability bundles that extend the agent:
 *
 *   - knowledge:  SKILL.md injected into system prompt (how to use an API, patterns)
 *   - script:     Knowledge + executable scripts the agent invokes via exec
 *   - tool:       Registers new tool definitions in the ToolRegistry
 *   - module:     Full Eta module with lifecycle (init/dispose, event bus)
 *
 * Skills declare permissions for what they need (network, files, env vars).
 * The runtime enforces declared boundaries where possible and surfaces
 * violations where enforcement isn't feasible (e.g. exec).
 *
 * Design:
 *   - skill.ts authored in TypeScript, compiled to skill.js for runtime
 *   - SKILL.md is the knowledge payload — injected based on autoLoad strategy
 *   - Security review is mandatory before installation from external sources
 *   - Permissions are declarative — the skill says what it needs, runtime gates it
 */

import type { ToolDefinition } from '../tools/types.js';

// ─── Permission Model ─────────────────────────────────────────────────────────

export interface SkillPermissions {
  /** Allowed network destinations (domains or IPs). Empty = no network access. */
  network?: string[];
  /** Allowed file paths (read/write). Globs supported. Empty = no file access beyond skill dir. */
  files?: string[];
  /** Environment variables the skill needs access to */
  env?: string[];
  /** Core tools the skill may invoke (e.g. 'exec', 'web_fetch'). Empty = knowledge only. */
  tools?: string[];
}

// ─── Auto-Load Strategy ───────────────────────────────────────────────────────

/**
 * Controls when a skill's SKILL.md gets injected into the system prompt.
 *
 * - 'always':     Every turn. Use for small, frequently-needed skills.
 * - 'on-mention': When user message matches keywords. Most skills use this.
 * - 'manual':     Only when explicitly requested (e.g. "/skill load weather").
 */
export type SkillAutoLoad = 'always' | 'on-mention' | 'manual';

// ─── Skill Types ──────────────────────────────────────────────────────────────

/**
 * - 'knowledge': SKILL.md only — context injection, no code execution
 * - 'script':    SKILL.md + scripts in scripts/ directory
 * - 'tool':      Provides tool definitions registered in ToolRegistry
 * - 'module':    Full Eta module with init/dispose lifecycle
 */
export type SkillType = 'knowledge' | 'script' | 'tool' | 'module';

// ─── Skill Manifest ───────────────────────────────────────────────────────────

/**
 * The skill.js/skill.ts manifest — metadata + config for a skill.
 *
 * This is what the skill author writes. The runtime reads it to know
 * how to load, gate, and inject the skill.
 */
export interface SkillManifest {
  /** Unique skill identifier (kebab-case, e.g. 'weather', 'twitter-bird') */
  id: string;
  /** SemVer version string */
  version: string;
  /** Skill type — determines how the runtime treats it */
  type: SkillType;
  /** Human-readable description (shown in search, listings, context injection headers) */
  description: string;

  /** When to inject SKILL.md into system prompt */
  autoLoad: SkillAutoLoad;
  /** Keywords for on-mention matching (case-insensitive) */
  keywords?: string[];

  /** Declared permissions — what the skill needs access to */
  permissions?: SkillPermissions;

  /**
   * Tool definitions provided by this skill (type: 'tool' only).
   * These are registered in the ToolRegistry at load time.
   * Handlers reference script paths or inline functions.
   */
  tools?: SkillToolDefinition[];

  /**
   * Module entry point (type: 'module' only).
   * Path relative to skill directory, e.g. 'module.js'.
   */
  moduleEntry?: string;

  /** Author or maintainer */
  author?: string;
  /** Source URL (GitHub, etc.) */
  source?: string;
  /** License identifier */
  license?: string;
  /** Tags for categorization and search */
  tags?: string[];
}

// ─── Skill Tool Definition ────────────────────────────────────────────────────

/**
 * Tool definition provided by a skill.
 *
 * Unlike core ToolDefinition, the handler here is a script path
 * that gets wrapped in an exec-based handler by the skill loader.
 * This keeps skills from providing arbitrary JS that runs in the
 * runtime process.
 */
export interface SkillToolDefinition {
  name: string;
  description: string;
  /** JSON Schema for parameters */
  parameters: Record<string, unknown>;
  /**
   * Script to execute when tool is called.
   * Path relative to skill directory (e.g. 'scripts/fetch.sh').
   * Receives parameters as JSON on stdin or as CLI args.
   */
  script: string;
  /** How to pass parameters to the script */
  paramPassing?: 'stdin-json' | 'cli-args';
}

// ─── Security Review ──────────────────────────────────────────────────────────

export type ReviewRisk = 'safe' | 'low' | 'medium' | 'high' | 'critical';

export interface SkillReview {
  /** Skill ID + version this review covers */
  skillId: string;
  version: string;
  /** SHA-256 hash of all skill content at review time */
  contentHash: string;
  /** When the review was performed */
  reviewedAt: string;
  /** Overall risk assessment */
  risk: ReviewRisk;
  /** Detailed findings from the LLM reviewer */
  findings: string;
  /** Whether a human approved this skill (overrides LLM review) */
  humanApproved?: boolean;
  /** Who approved it */
  approvedBy?: string;
}

// ─── Installed Skill State ────────────────────────────────────────────────────

export type SkillStatus = 'active' | 'disabled' | 'quarantined';

export interface InstalledSkill {
  /** Skill ID */
  id: string;
  /** Installed version */
  version: string;
  /** Absolute path to skill directory */
  path: string;
  /** Current status */
  status: SkillStatus;
  /** When installed */
  installedAt: string;
  /** SHA-256 hash of all skill content at install/review time */
  contentHash?: string;
  /** Most recent security review */
  review?: SkillReview;
}

// ─── Skills Registry (manifest.json) ──────────────────────────────────────────

/**
 * The local skills registry — tracks all installed skills and their state.
 * Persisted at ~/.eta/skills/manifest.json
 */
export interface SkillsRegistry {
  /** Registry format version */
  version: string;
  /** Installed skills keyed by ID */
  skills: Record<string, InstalledSkill>;
}
