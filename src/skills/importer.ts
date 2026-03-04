/**
 * src/skills/importer.ts
 *
 * SkillImporter — fetches skills from GitHub repos and converts them
 * into Eta-compatible skill packages for installation.
 *
 * Supports two formats:
 *   1. Vercel-style: SKILL.md with YAML frontmatter (knowledge payload + metadata)
 *   2. Eta-native:   skill.js manifest + SKILL.md (direct copy)
 *
 * Pipeline:
 *   GitHub repo → fetch SKILL.md + supporting files → parse frontmatter →
 *   generate skill.js manifest → stage in temp dir → return path for skill_install
 *
 * This replaces the bash script `import-vercel-skill.sh` with native runtime support.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';

const SOURCE = 'skill-importer';

// ─── Types ────────────────────────────────────────────────────────────────────

export interface ImportResult {
  /** Staged directory path ready for skill_install */
  stagedPath: string;
  /** Detected skill ID */
  id: string;
  /** Detected format */
  format: 'vercel' | 'eta-native';
  /** Skill description from manifest/frontmatter */
  description: string;
  /** Files fetched */
  files: string[];
}

export interface ListResult {
  /** Available skill directories in the repo */
  skills: string[];
  /** Repository description */
  repo: string;
}

interface ParsedFrontmatter {
  name?: string;
  description?: string;
  'allowed-tools'?: string;
  compatibility?: string;
  [key: string]: string | undefined;
}

// ─── GitHub Fetching ──────────────────────────────────────────────────────────

/**
 * Fetch a file from GitHub's raw content endpoint.
 * Returns null if not found (404).
 */
async function fetchGitHubFile(
  owner: string,
  repo: string,
  filepath: string,
  branch = 'main',
): Promise<string | null> {
  // Try raw.githubusercontent.com first (no API rate limits)
  const rawUrl = `https://raw.githubusercontent.com/${owner}/${repo}/${branch}/${filepath}`;
  try {
    const res = await fetch(rawUrl);
    if (res.ok) return await res.text();
    if (res.status === 404) return null;
    // Fall through to API
  } catch {
    // Fall through to API
  }

  // Fallback to GitHub API
  const apiUrl = `https://api.github.com/repos/${owner}/${repo}/contents/${filepath}?ref=${branch}`;
  try {
    const res = await fetch(apiUrl, {
      headers: { Accept: 'application/vnd.github.v3.raw' },
    });
    if (res.ok) return await res.text();
    return null;
  } catch {
    return null;
  }
}

/**
 * List directories at a path in a GitHub repo.
 */
async function listGitHubDirs(
  owner: string,
  repo: string,
  dirPath = '',
  branch = 'main',
): Promise<string[]> {
  const apiUrl = `https://api.github.com/repos/${owner}/${repo}/contents/${dirPath}?ref=${branch}`;
  try {
    const res = await fetch(apiUrl, {
      headers: { Accept: 'application/vnd.github.v3+json' },
    });
    if (!res.ok) return [];
    const items = (await res.json()) as Array<{ name: string; type: string }>;
    return items.filter((i) => i.type === 'dir').map((i) => i.name);
  } catch {
    return [];
  }
}

/**
 * List files at a path in a GitHub repo (non-recursive).
 */
async function listGitHubFiles(
  owner: string,
  repo: string,
  dirPath: string,
  branch = 'main',
): Promise<Array<{ name: string; type: string; path: string }>> {
  const apiUrl = `https://api.github.com/repos/${owner}/${repo}/contents/${dirPath}?ref=${branch}`;
  try {
    const res = await fetch(apiUrl, {
      headers: { Accept: 'application/vnd.github.v3+json' },
    });
    if (!res.ok) return [];
    return (await res.json()) as Array<{ name: string; type: string; path: string }>;
  } catch {
    return [];
  }
}

/**
 * Recursively fetch all files from a GitHub directory.
 */
async function fetchGitHubDir(
  owner: string,
  repo: string,
  dirPath: string,
  localDir: string,
  branch = 'main',
): Promise<string[]> {
  const items = await listGitHubFiles(owner, repo, dirPath, branch);
  const fetched: string[] = [];

  for (const item of items) {
    const localPath = path.join(localDir, item.name);

    if (item.type === 'file') {
      const content = await fetchGitHubFile(owner, repo, item.path, branch);
      if (content !== null) {
        fs.writeFileSync(localPath, content, 'utf-8');
        fetched.push(item.path);
      }
    } else if (item.type === 'dir') {
      fs.mkdirSync(localPath, { recursive: true });
      const subFiles = await fetchGitHubDir(owner, repo, item.path, localPath, branch);
      fetched.push(...subFiles);
    }
  }

  return fetched;
}

// ─── Frontmatter Parsing ──────────────────────────────────────────────────────

/**
 * Parse YAML frontmatter from a SKILL.md file.
 * Extracts the block between --- delimiters.
 */
function parseFrontmatter(content: string): ParsedFrontmatter {
  const match = content.match(/^---\n([\s\S]*?)\n---/);
  if (!match) return {};

  const yaml = match[1];
  const result: ParsedFrontmatter = {};

  for (const line of yaml.split('\n')) {
    const colonIdx = line.indexOf(':');
    if (colonIdx === -1) continue;

    const key = line.slice(0, colonIdx).trim();
    let value = line.slice(colonIdx + 1).trim();

    // Strip quotes
    if ((value.startsWith('"') && value.endsWith('"')) ||
        (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }

    result[key] = value;
  }

  return result;
}

/**
 * Extract keywords from a description string.
 */
function extractKeywords(description: string): string[] {
  const stopWords = new Set([
    'a', 'an', 'the', 'and', 'or', 'for', 'to', 'in', 'of', 'is', 'it',
    'this', 'that', 'with', 'from', 'as', 'on', 'at', 'by', 'be', 'use',
    'when', 'your', 'you', 'are', 'can', 'will', 'has', 'have', 'do', 'does',
    'not', 'but', 'its', 'any', 'all', 'more', 'about', 'into', 'over', 'out',
    'up', 'just', 'than', 'then', 'some', 'also', 'should', 'could', 'would',
    'may', 'might', 'was', 'were', 'been', 'being',
  ]);

  return description
    .toLowerCase()
    .replace(/[^a-z\s]/g, '')
    .split(/\s+/)
    .filter((w) => w.length > 2 && !stopWords.has(w))
    .filter((v, i, a) => a.indexOf(v) === i)  // deduplicate
    .slice(0, 15);
}

/**
 * Map Vercel allowed-tools string to Eta permissions.
 */
function mapPermissions(allowedTools?: string): Record<string, unknown> {
  if (!allowedTools) return {};

  const perms: Record<string, unknown> = {};
  const lower = allowedTools.toLowerCase();

  if (/bash|shell|exec/.test(lower)) perms.tools = ['exec'];
  if (/read|file|write/.test(lower)) perms.files = ['*'];
  if (/browser|fetch|http|curl/.test(lower)) perms.network = true;

  return perms;
}

/**
 * Generate a skill.js ESM manifest from parsed frontmatter.
 */
function generateSkillJs(
  name: string,
  description: string,
  keywords: string[],
  permissions: Record<string, unknown>,
  source?: string,
): string {
  const kwArray = JSON.stringify(keywords);
  const permsJson = JSON.stringify(permissions);
  const safeDesc = description.replace(/\\/g, '\\\\').replace(/"/g, '\\"').slice(0, 200);
  const sourceComment = source ? `\n// Source: ${source}` : '';

  return `// Auto-generated from Vercel agent skill format by Eta skill_import
// Converted: ${new Date().toISOString()}${sourceComment}

export default {
  id: "${name}",
  version: "1.0.0",
  type: "knowledge",
  description: "${safeDesc}",
  autoLoad: "on-mention",
  keywords: ${kwArray},
  permissions: ${permsJson},
};
`;
}

// ─── Public API ───────────────────────────────────────────────────────────────

/**
 * Parse a source string into owner/repo/branch components.
 * Accepts: "owner/repo", "owner/repo@branch", "https://github.com/owner/repo"
 */
export function parseSource(source: string): { owner: string; repo: string; branch: string } {
  // Strip GitHub URL prefix
  let clean = source
    .replace(/^https?:\/\/github\.com\//, '')
    .replace(/\.git$/, '')
    .replace(/\/$/, '');

  // Extract branch
  let branch = 'main';
  if (clean.includes('@')) {
    const parts = clean.split('@');
    clean = parts[0];
    branch = parts[1];
  }

  const [owner, repo] = clean.split('/');
  if (!owner || !repo) {
    throw new Error(`Invalid source: "${source}". Expected "owner/repo" or GitHub URL.`);
  }

  return { owner, repo, branch };
}

/**
 * List available skills in a GitHub repository.
 * Looks for directories containing SKILL.md or skill.js.
 */
export async function listRemoteSkills(source: string): Promise<ListResult> {
  const { owner, repo, branch } = parseSource(source);
  const dirs = await listGitHubDirs(owner, repo, '', branch);

  // Filter to directories that contain a skill (check for SKILL.md or skill.js)
  const skills: string[] = [];
  for (const dir of dirs) {
    const hasSkillMd = await fetchGitHubFile(owner, repo, `${dir}/SKILL.md`, branch);
    const hasSkillJs = await fetchGitHubFile(owner, repo, `${dir}/skill.js`, branch);
    if (hasSkillMd !== null || hasSkillJs !== null) {
      skills.push(dir);
    }
  }

  return { skills, repo: `${owner}/${repo}` };
}

/**
 * Import a skill from a GitHub repository.
 *
 * Fetches the skill directory, detects format (Vercel vs Eta-native),
 * generates skill.js if needed, and stages for installation.
 */
export async function importSkill(
  source: string,
  skillName: string,
): Promise<ImportResult> {
  const { owner, repo, branch } = parseSource(source);
  const skillPath = skillName; // skill name = directory name in repo

  // Create staging directory
  const stagingBase = path.join(os.tmpdir(), 'eta-skill-import');
  const stagingDir = path.join(stagingBase, skillName);
  if (fs.existsSync(stagingDir)) {
    fs.rmSync(stagingDir, { recursive: true });
  }
  fs.mkdirSync(stagingDir, { recursive: true });

  const fetchedFiles: string[] = [];

  // Check if this is an Eta-native skill (has skill.js)
  const skillJsContent = await fetchGitHubFile(owner, repo, `${skillPath}/skill.js`, branch);
  const isEtaNative = skillJsContent !== null;

  // Fetch SKILL.md (required for both formats)
  const skillMd = await fetchGitHubFile(owner, repo, `${skillPath}/SKILL.md`, branch);
  if (!skillMd && !isEtaNative) {
    throw new Error(
      `No SKILL.md found at ${owner}/${repo}/${skillPath}/SKILL.md — ` +
      `is "${skillName}" a valid skill in this repo?`,
    );
  }

  if (skillMd) {
    fs.writeFileSync(path.join(stagingDir, 'SKILL.md'), skillMd, 'utf-8');
    fetchedFiles.push('SKILL.md');
  }

  // Fetch supporting directories
  const supportDirs = ['scripts', 'references', 'templates', 'assets'];
  for (const dir of supportDirs) {
    const localDir = path.join(stagingDir, dir);
    const items = await listGitHubFiles(owner, repo, `${skillPath}/${dir}`, branch);
    if (items.length > 0) {
      fs.mkdirSync(localDir, { recursive: true });
      const files = await fetchGitHubDir(owner, repo, `${skillPath}/${dir}`, localDir, branch);
      fetchedFiles.push(...files.map((f) => f.replace(`${skillPath}/`, '')));
    }
  }

  let id: string;
  let description: string;
  let format: 'vercel' | 'eta-native';

  if (isEtaNative) {
    // ─── Eta-native skill: copy skill.js directly ───────────────────────
    format = 'eta-native';
    fs.writeFileSync(path.join(stagingDir, 'skill.js'), skillJsContent!, 'utf-8');
    fetchedFiles.push('skill.js');

    // Also fetch any other JS/TS files in the skill root
    const rootFiles = await listGitHubFiles(owner, repo, skillPath, branch);
    for (const file of rootFiles) {
      if (file.type === 'file' && file.name !== 'SKILL.md' && file.name !== 'skill.js') {
        const content = await fetchGitHubFile(owner, repo, file.path, branch);
        if (content !== null) {
          fs.writeFileSync(path.join(stagingDir, file.name), content, 'utf-8');
          fetchedFiles.push(file.name);
        }
      }
    }

    // Parse the manifest to get id and description
    // Simple extraction — just look for id: and description: fields
    const idMatch = skillJsContent!.match(/id:\s*["']([^"']+)["']/);
    const descMatch = skillJsContent!.match(/description:\s*["']([^"']+)["']/);
    id = idMatch?.[1] ?? skillName;
    description = descMatch?.[1] ?? `Imported from ${owner}/${repo}`;
  } else {
    // ─── Vercel-style: parse frontmatter, generate skill.js ─────────────
    format = 'vercel';
    const frontmatter = parseFrontmatter(skillMd!);

    id = frontmatter.name ?? skillName;
    description = frontmatter.description ?? `Imported from ${owner}/${repo}/${skillName}`;
    const keywords = extractKeywords(description);
    // Add the skill name itself as a keyword
    keywords.unshift(skillName.toLowerCase());
    const permissions = mapPermissions(frontmatter['allowed-tools']);

    const skillJs = generateSkillJs(
      id,
      description,
      keywords,
      permissions,
      `https://github.com/${owner}/${repo}/tree/${branch}/${skillPath}`,
    );

    fs.writeFileSync(path.join(stagingDir, 'skill.js'), skillJs, 'utf-8');
    fetchedFiles.push('skill.js (generated)');
  }

  console.log(
    `[${SOURCE}] staged ${format} skill "${id}" from ${owner}/${repo}/${skillPath} ` +
    `(${fetchedFiles.length} files) → ${stagingDir}`,
  );

  return { stagedPath: stagingDir, id, format, description, files: fetchedFiles };
}
