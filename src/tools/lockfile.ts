/**
 * src/tools/lockfile.ts
 *
 * Multi-tenant repo lockfile system for coordinating file mutations
 * across agents and sessions.
 *
 * Design:
 * - `.agent-lock` files placed at any directory level
 * - Sled: walks up from target path to root, first lockfile found wins
 * - Multi-tenant: multiple agents/sessions can coexist if their claimed
 *   paths don't overlap
 * - write/edit: hard block if path overlaps another tenant's claim
 * - exec: soft advisory — surfaces lock info, agent decides
 * - Claims auto-expire after a configurable timeout
 *
 * Lockfile format:
 * {
 *   "claims": [
 *     {
 *       "agent": "spiral",
 *       "session": "main:telegram:123456789",
 *       "since": "2026-02-21T21:15:00.000Z",
 *       "intent": "fixing relay @mention detection",
 *       "paths": ["src/runtime/boot.ts", "src/channels/mesh/"],
 *       "expiresAt": "2026-02-21T21:45:00.000Z"
 *     }
 *   ]
 * }
 */

import { readFileSync, writeFileSync, existsSync, mkdirSync, statSync, unlinkSync } from 'fs';
import { resolve, dirname, relative, sep, join } from 'path';

// ─── Types ────────────────────────────────────────────────────────────────────

export interface LockClaim {
  agent: string;
  session: string;
  since: string;
  intent: string;
  /** Relative paths from the lockfile's directory. Dirs end with '/'. */
  paths: string[];
  expiresAt: string;
}

export interface LockFile {
  claims: LockClaim[];
}

export interface LockCheckResult {
  locked: boolean;
  lockfilePath: string | null;
  /** Claims that conflict with the target path (from other tenants) */
  conflicts: LockClaim[];
  /** All active claims in the lockfile (for info) */
  allClaims: LockClaim[];
}

// ─── Constants ────────────────────────────────────────────────────────────────

const LOCKFILE_NAME = '.agent-lock';
const DEFAULT_TTL_MS = 30 * 60 * 1000; // 30 minutes

// ─── Sled: walk up directory tree ─────────────────────────────────────────────

/**
 * Walk up from `startPath` to find the nearest `.agent-lock` file.
 * Returns the full path to the lockfile and the directory it's in,
 * or null if none found.
 */
export function findLockfile(startPath: string): { lockfilePath: string; lockDir: string } | null {
  let dir = resolve(startPath);

  // If startPath is a file, start from its directory
  if (!existsSync(dir) || !isDirectory(dir)) {
    dir = dirname(dir);
  }

  const root = (sep === '/' ? '/' : dir.slice(0, 3)); // Unix: /, Windows: C:\

  while (true) {
    const candidate = join(dir, LOCKFILE_NAME);
    if (existsSync(candidate)) {
      return { lockfilePath: candidate, lockDir: dir };
    }
    const parent = dirname(dir);
    if (parent === dir) break; // reached filesystem root
    dir = parent;
  }

  return null;
}

function isDirectory(p: string): boolean {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
}

// ─── Read / Write lockfile ────────────────────────────────────────────────────

export function readLockFile(lockfilePath: string): LockFile {
  try {
    const raw = readFileSync(lockfilePath, 'utf8');
    const parsed = JSON.parse(raw) as LockFile;
    if (!Array.isArray(parsed.claims)) {
      return { claims: [] };
    }
    return parsed;
  } catch {
    return { claims: [] };
  }
}

export function writeLockFile(lockfilePath: string, lockfile: LockFile): void {
  mkdirSync(dirname(lockfilePath), { recursive: true });
  writeFileSync(lockfilePath, JSON.stringify(lockfile, null, 2), 'utf8');
}

// ─── Expiry ───────────────────────────────────────────────────────────────────

/** Remove expired claims from a lockfile. Returns cleaned version. */
export function reapExpired(lockfile: LockFile): LockFile {
  const now = Date.now();
  return {
    claims: lockfile.claims.filter((c) => new Date(c.expiresAt).getTime() > now),
  };
}

// ─── Path overlap detection ───────────────────────────────────────────────────

/**
 * Check if a target path (relative to lockDir) overlaps with a claim's paths.
 *
 * Rules:
 * - Directory claim "src/channels/" covers everything under src/channels/
 * - File claim "src/runtime/boot.ts" only matches that exact file
 * - Target "src/runtime/boot.ts" overlaps with claim "src/runtime/" (parent dir)
 * - Target "src/runtime/" overlaps with claim "src/runtime/boot.ts" (contains file)
 */
export function pathOverlaps(targetRelative: string, claimPaths: string[]): boolean {
  const normalizedTarget = normalizePath(targetRelative);

  for (const claimPath of claimPaths) {
    const normalizedClaim = normalizePath(claimPath);

    // Exact match
    if (normalizedTarget === normalizedClaim) return true;

    // Claim is a directory (ends with /) — check if target is under it
    if (normalizedClaim.endsWith('/')) {
      if (normalizedTarget.startsWith(normalizedClaim)) return true;
      // Target is a parent directory of the claim
      if ((normalizedTarget + '/').length < normalizedClaim.length &&
          normalizedClaim.startsWith(normalizedTarget.endsWith('/') ? normalizedTarget : normalizedTarget + '/')) {
        return true;
      }
    }

    // Target is a directory — check if claim is under it
    if (normalizedTarget.endsWith('/')) {
      if (normalizedClaim.startsWith(normalizedTarget)) return true;
    }

    // Both are files — check if one is parent dir of the other
    // Target "src/runtime/boot.ts" vs claim "src/runtime/"
    const claimAsDir = normalizedClaim.endsWith('/') ? normalizedClaim : normalizedClaim + '/';
    const targetAsDir = normalizedTarget.endsWith('/') ? normalizedTarget : normalizedTarget + '/';
    if (normalizedTarget.startsWith(claimAsDir) || normalizedClaim.startsWith(targetAsDir)) {
      return true;
    }
  }

  return false;
}

function normalizePath(p: string): string {
  return p.replace(/\\/g, '/').replace(/^\/+/, '');
}

// ─── Core: check if a path is locked by another tenant ────────────────────────

/**
 * Check if writing to `targetPath` would conflict with any existing claims
 * from a different agent/session.
 *
 * Returns conflicts (if any) and the lockfile location.
 */
export function checkLock(
  targetPath: string,
  agent: string,
  session: string,
): LockCheckResult {
  const result = findLockfile(targetPath);
  if (!result) {
    return { locked: false, lockfilePath: null, conflicts: [], allClaims: [] };
  }

  const { lockfilePath, lockDir } = result;
  let lockfile = readLockFile(lockfilePath);
  lockfile = reapExpired(lockfile);

  // Compute relative path from lockDir to target
  const targetRelative = normalizePath(relative(lockDir, resolve(targetPath)));

  const conflicts: LockClaim[] = [];
  for (const claim of lockfile.claims) {
    // Same agent AND same session = own claim, no conflict
    if (claim.agent === agent && claim.session === session) continue;

    if (pathOverlaps(targetRelative, claim.paths)) {
      conflicts.push(claim);
    }
  }

  // Write back cleaned lockfile (reap expired)
  writeLockFile(lockfilePath, lockfile);

  return {
    locked: conflicts.length > 0,
    lockfilePath,
    conflicts,
    allClaims: lockfile.claims,
  };
}

// ─── Claim / Release ──────────────────────────────────────────────────────────

export interface ClaimOptions {
  agent: string;
  session: string;
  intent: string;
  paths: string[];
  /** TTL in milliseconds. Default: 30 minutes. */
  ttlMs?: number;
}

/**
 * Acquire a claim in the lockfile nearest to `repoDir`.
 * If no lockfile exists, creates one at `repoDir`.
 *
 * Returns conflicts if the claim overlaps with another tenant.
 * If force=true, adds the claim anyway (with conflicts reported).
 */
export function acquireClaim(
  repoDir: string,
  options: ClaimOptions,
  force = false,
): { success: boolean; lockfilePath: string; conflicts: LockClaim[] } {
  const found = findLockfile(repoDir);
  const lockfilePath = found?.lockfilePath ?? join(resolve(repoDir), LOCKFILE_NAME);
  const lockDir = found?.lockDir ?? resolve(repoDir);

  let lockfile = existsSync(lockfilePath) ? readLockFile(lockfilePath) : { claims: [] };
  lockfile = reapExpired(lockfile);

  // Normalize claim paths relative to lockDir
  const normalizedPaths = options.paths.map((p) => {
    const abs = resolve(repoDir, p);
    return normalizePath(relative(lockDir, abs));
  });

  // Check for conflicts
  const conflicts: LockClaim[] = [];
  for (const existing of lockfile.claims) {
    if (existing.agent === options.agent && existing.session === options.session) continue;
    for (const newPath of normalizedPaths) {
      if (pathOverlaps(newPath, existing.paths)) {
        conflicts.push(existing);
        break;
      }
    }
  }

  if (conflicts.length > 0 && !force) {
    return { success: false, lockfilePath, conflicts };
  }

  // Remove any existing claim from this agent+session (update)
  lockfile.claims = lockfile.claims.filter(
    (c) => !(c.agent === options.agent && c.session === options.session),
  );

  const ttl = options.ttlMs ?? DEFAULT_TTL_MS;
  const now = new Date();

  lockfile.claims.push({
    agent: options.agent,
    session: options.session,
    since: now.toISOString(),
    intent: options.intent,
    paths: normalizedPaths,
    expiresAt: new Date(now.getTime() + ttl).toISOString(),
  });

  writeLockFile(lockfilePath, lockfile);

  return { success: true, lockfilePath, conflicts };
}

/**
 * Release claims for a given agent+session from the nearest lockfile.
 * If no claims remain, removes the lockfile.
 */
export function releaseClaim(
  repoDir: string,
  agent: string,
  session: string,
): { released: boolean; lockfilePath: string | null } {
  const found = findLockfile(repoDir);
  if (!found) return { released: false, lockfilePath: null };

  const { lockfilePath } = found;
  let lockfile = readLockFile(lockfilePath);
  lockfile = reapExpired(lockfile);

  const before = lockfile.claims.length;
  lockfile.claims = lockfile.claims.filter(
    (c) => !(c.agent === agent && c.session === session),
  );

  if (lockfile.claims.length === 0) {
    // No claims left — remove lockfile
    try {
      unlinkSync(lockfilePath);
    } catch { /* ignore */ }
    return { released: before > lockfile.claims.length, lockfilePath };
  }

  writeLockFile(lockfilePath, lockfile);
  return { released: before > lockfile.claims.length, lockfilePath };
}

/**
 * Get status of all claims from the nearest lockfile.
 */
export function lockStatus(
  dir: string,
): { lockfilePath: string | null; claims: LockClaim[] } {
  const found = findLockfile(dir);
  if (!found) return { lockfilePath: null, claims: [] };

  let lockfile = readLockFile(found.lockfilePath);
  lockfile = reapExpired(lockfile);
  writeLockFile(found.lockfilePath, lockfile);

  return { lockfilePath: found.lockfilePath, claims: lockfile.claims };
}

// ─── Format helpers for tool responses ────────────────────────────────────────

export function formatConflicts(conflicts: LockClaim[]): string {
  return conflicts
    .map((c) =>
      `⚠️ LOCKED by ${c.agent} (${c.session}) since ${c.since}: "${c.intent}" — paths: ${c.paths.join(', ')} (expires ${c.expiresAt})`,
    )
    .join('\n');
}

// ─── Tool wrappers ────────────────────────────────────────────────────────────

import type { ToolDefinition, ToolResult, ToolContext } from './types.js';

/**
 * Wrap a file-mutating tool (write, edit) with lockfile checking.
 * If the target path conflicts with another tenant's claim, the tool
 * returns an error instead of executing.
 *
 * The agent name is derived from the config, passed in at wrap time.
 */
export function withLockCheck(
  tool: ToolDefinition,
  agentName: string,
): ToolDefinition {
  const originalHandler = tool.handler;

  return {
    ...tool,
    async handler(params: Record<string, unknown>, context: ToolContext): Promise<ToolResult> {
      const rawPath = params['path'] as string | undefined;
      if (rawPath) {
        const filePath = resolve(context.workspaceDir, rawPath);
        const check = checkLock(filePath, agentName, context.sessionKey);

        if (check.locked) {
          return {
            status: 'error',
            error:
              `🔒 Write blocked — path conflicts with active lock:\n` +
              `${formatConflicts(check.conflicts)}\n\n` +
              `Use lock_status to see all claims, or wait for the lock to expire.`,
          };
        }
      }

      return originalHandler(params, context);
    },
  };
}

/**
 * Check lockfile for an exec working directory and return advisory info.
 * Returns null if no locks, or a warning string if the workdir is in a locked tree.
 */
export function execLockAdvisory(
  workdir: string,
  agentName: string,
  sessionKey: string,
): string | null {
  const found = findLockfile(workdir);
  if (!found) return null;

  let lockfile = readLockFile(found.lockfilePath);
  lockfile = reapExpired(lockfile);

  // Filter to claims from other tenants
  const otherClaims = lockfile.claims.filter(
    (c) => !(c.agent === agentName && c.session === sessionKey),
  );

  if (otherClaims.length === 0) return null;

  return (
    `⚠️ ADVISORY: Working directory is in a locked repo tree.\n` +
    `Active claims from other agents:\n` +
    formatConflicts(otherClaims) +
    `\nRead operations are safe. Mutations should use lock_claim first.`
  );
}

/**
 * Wrap the exec tool with lockfile advisory. When exec runs in a directory
 * that has locks from other tenants, the advisory is included in the response.
 */
export function withExecAdvisory(
  tool: ToolDefinition,
  agentName: string,
): ToolDefinition {
  const originalHandler = tool.handler;

  return {
    ...tool,
    async handler(params: Record<string, unknown>, context: ToolContext): Promise<ToolResult> {
      const result = await originalHandler(params, context);

      // Only advise on successful exec spawns
      if (result.status !== 'success') return result;

      const workdir = (params['workdir'] as string | undefined) ?? context.workspaceDir;
      const advisory = execLockAdvisory(workdir, agentName, context.sessionKey);

      if (advisory && result.data && typeof result.data === 'object') {
        return {
          ...result,
          data: { ...(result.data as Record<string, unknown>), lockAdvisory: advisory },
        };
      }

      return result;
    },
  };
}
