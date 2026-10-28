/**
 * src/sessions/session-store.ts
 *
 * JSONL-based persistence layer for Eta sessions.
 *
 * Storage layout:
 *   <sessionsDir>/
 *     <safe_key>.jsonl         — working session file (rewritten on compaction)
 *     <safe_key>.canonical.jsonl — append-only immutable log (NEVER rewritten)
 *     <safe_key>.meta.json     — session metadata + header (rewritten on save)
 *   <sessionsDir>/archive/
 *     <safe_key>.jsonl         — archived sessions (moved, not deleted)
 *     <safe_key>.canonical.jsonl — archived canonical logs
 *     <safe_key>.meta.json
 *
 * Key design decisions:
 * - addMessage appends to BOTH working and canonical files
 * - save() does a full rewrite of the WORKING file only — called after compaction
 * - The canonical file is NEVER rewritten — it is the immutable conversation record
 * - Colons in session keys are replaced with underscores for filesystem safety
 * - Meta sidecar is kept separate so the JSONL file is a clean message log
 * - list() reads only meta sidecars (cheap); never loads full message arrays
 * - Errors thrown (not swallowed) — callers decide how to handle persistence failures
 *
 * The canonical log exists because compaction destroys raw messages to fit the
 * context window. Before this change, architecture-level insights discussed in
 * conversation were permanently lost when the compactor rewrote the JSONL file.
 * The canonical log preserves every message ever exchanged, searchable forever.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import type { Session, SessionMessage, SessionMetadata, SessionSummary } from './types.js';

// ─── Types ────────────────────────────────────────────────────────────────────

/** Filter options for SessionStore.list() */
export interface SessionListFilter {
  /** Only return sessions belonging to this agent */
  agentId?: string;
  /** Only return sessions whose lastActiveAt is >= this Unix ms timestamp */
  activeAfter?: number;
}

/** What we store in the .meta.json sidecar */
interface MetaFile {
  key: string;
  agentId: string;
  createdAt: number;
  lastActiveAt: number;
  metadata: SessionMetadata;
}

// ─── SessionStore ─────────────────────────────────────────────────────────────

export class SessionStore {
  private readonly sessionsDir: string;
  private readonly archiveDir: string;

  constructor({ sessionsDir }: { sessionsDir: string }) {
    this.sessionsDir = sessionsDir;
    this.archiveDir = path.join(sessionsDir, 'archive');

    // Ensure directories exist — create on first use
    fs.mkdirSync(this.sessionsDir, { recursive: true });
    fs.mkdirSync(this.archiveDir, { recursive: true });
  }

  // ─── Key Mapping ────────────────────────────────────────────────────────────

  /**
   * Convert a session key to a filesystem-safe filename stem.
   * Colons are the common separator in session keys and are forbidden on Windows.
   */
  private toSafeKey(key: string): string {
    return key.replace(/:/g, '_');
  }

  private jsonlPath(key: string, dir?: string): string {
    return path.join(dir ?? this.sessionsDir, `${this.toSafeKey(key)}.jsonl`);
  }

  private metaPath(key: string, dir?: string): string {
    return path.join(dir ?? this.sessionsDir, `${this.toSafeKey(key)}.meta.json`);
  }

  private canonicalPath(key: string, dir?: string): string {
    return path.join(dir ?? this.sessionsDir, `${this.toSafeKey(key)}.canonical.jsonl`);
  }

  // ─── Create ─────────────────────────────────────────────────────────────────

  /**
   * Create a new empty session and persist its metadata.
   * Throws if a session with this key already exists.
   */
  create(key: string, agentId: string): Session {
    const metaFilePath = this.metaPath(key);
    if (fs.existsSync(metaFilePath)) {
      throw new Error(`SessionStore: session '${key}' already exists`);
    }

    const now = Date.now();
    const session: Session = {
      key,
      agentId,
      createdAt: now,
      lastActiveAt: now,
      messages: [],
      metadata: {
        totalTokens: 0,
        messageCount: 0,
        model: '',
        compactionCount: 0,
      },
    };

    this.writeMeta(session);
    // Create empty JSONL files to mark the session as existing
    fs.writeFileSync(this.jsonlPath(key), '', 'utf-8');
    fs.writeFileSync(this.canonicalPath(key), '', 'utf-8');

    return session;
  }

  // ─── Load ────────────────────────────────────────────────────────────────────

  /**
   * Load a session from disk by key.
   * Returns null if no such session exists.
   *
   * Reads the meta sidecar for header fields, then replays the JSONL file
   * to reconstruct the message array.
   */
  load(key: string): Session | null {
    const metaFilePath = this.metaPath(key);
    if (!fs.existsSync(metaFilePath)) return null;

    const meta = this.readMeta(metaFilePath);
    const messages = this.readMessages(this.jsonlPath(key));

    return {
      key: meta.key,
      agentId: meta.agentId,
      createdAt: meta.createdAt,
      lastActiveAt: meta.lastActiveAt,
      messages,
      metadata: meta.metadata,
    };
  }

  // ─── Append ──────────────────────────────────────────────────────────────────

  /**
   * Append a single message to the session's working JSONL AND canonical log.
   * O(1) — opens files in append mode, writes one line each, closes.
   * Does NOT update the meta sidecar — the caller (SessionManager) handles that.
   *
   * The canonical log is append-only and never rewritten — it preserves every
   * message for the lifetime of the session, surviving compaction intact.
   */
  append(key: string, message: SessionMessage): void {
    const jsonlFilePath = this.jsonlPath(key);
    if (!fs.existsSync(jsonlFilePath)) {
      throw new Error(`SessionStore: session '${key}' does not exist`);
    }

    const line = JSON.stringify(message) + '\n';
    fs.appendFileSync(jsonlFilePath, line, 'utf-8');

    // Append to canonical log — create if missing (handles pre-existing sessions)
    const canonicalFilePath = this.canonicalPath(key);
    fs.appendFileSync(canonicalFilePath, line, 'utf-8');
  }

  /**
   * Persist updated metadata for a session (e.g. after addMessage updates totals).
   * Cheaper than save() — only rewrites the small sidecar file.
   */
  saveMeta(key: string, session: Session): void {
    this.writeMeta(session);
  }

  // ─── Save (full rewrite) ─────────────────────────────────────────────────────

  /**
   * Fully rewrite the WORKING session JSONL file and metadata.
   * Called only after compaction — regular message additions use append().
   *
   * IMPORTANT: This ONLY rewrites the working .jsonl file. The .canonical.jsonl
   * file is NEVER touched by save(). The canonical log preserves every raw
   * message forever, even after compaction destroys them from the working file.
   *
   * Writes to a temp file then renames for atomic-ish replacement.
   */
  save(key: string, session: Session): void {
    const jsonlFilePath = this.jsonlPath(key);
    const tmpPath = jsonlFilePath + '.tmp';

    const lines = session.messages.map(m => JSON.stringify(m)).join('\n');
    fs.writeFileSync(tmpPath, lines.length > 0 ? lines + '\n' : '', 'utf-8');
    fs.renameSync(tmpPath, jsonlFilePath);

    this.writeMeta(session);
  }

  // ─── Quarantine ────────────────────────────────────────────────────────────

  private get quarantineDir(): string {
    return path.join(this.sessionsDir, 'quarantine');
  }

  /** Write quarantined messages to <sessionsDir>/quarantine/<key>-<ts>.jsonl. First line is a header. */
  writeQuarantine(key: string, messages: SessionMessage[], reason: string): string {
    fs.mkdirSync(this.quarantineDir, { recursive: true });
    const ts = new Date().toISOString().replace(/[:.]/g, '-');
    const file = path.join(this.quarantineDir, `${this.toSafeKey(key)}-${ts}.jsonl`);
    const header = JSON.stringify({ _quarantine: true, key, reason, at: new Date().toISOString(), count: messages.length });
    fs.writeFileSync(file, header + '\n' + messages.map((m) => JSON.stringify(m)).join('\n') + '\n', 'utf-8');
    return file;
  }

  /** Most recent not-yet-restored quarantine file for a key. */
  latestQuarantine(key: string): { file: string; messages: SessionMessage[] } | null {
    if (!fs.existsSync(this.quarantineDir)) return null;
    const prefix = `${this.toSafeKey(key)}-`;
    const files = fs.readdirSync(this.quarantineDir)
      .filter((f) => f.startsWith(prefix) && f.endsWith('.jsonl'))
      .sort();
    const latest = files[files.length - 1];
    if (!latest) return null;
    const file = path.join(this.quarantineDir, latest);
    const lines = fs.readFileSync(file, 'utf-8').split('\n').filter((l) => l.trim());
    const messages: SessionMessage[] = [];
    for (const l of lines) {
      try {
        const obj = JSON.parse(l);
        if (!obj._quarantine) messages.push(obj as SessionMessage);
      } catch { /* skip corrupt line */ }
    }
    return { file, messages };
  }

  /** Rename a restored quarantine file so it isn't restored twice (kept for audit). */
  markQuarantineRestored(file: string): void {
    try { fs.renameSync(file, file.replace(/\.jsonl$/, '.restored')); } catch { /* best effort */ }
  }

  // ─── List ─────────────────────────────────────────────────────────────────────

  /**
   * List sessions, optionally filtered by agentId and/or lastActiveAt.
   * Reads only the meta sidecars — does not load message arrays.
   */
  list(filter?: SessionListFilter): SessionSummary[] {
    const entries = fs.readdirSync(this.sessionsDir, { withFileTypes: true });
    const summaries: SessionSummary[] = [];

    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith('.meta.json')) continue;

      try {
        const metaFilePath = path.join(this.sessionsDir, entry.name);
        const meta = this.readMeta(metaFilePath);

        if (filter?.agentId !== undefined && meta.agentId !== filter.agentId) continue;
        if (filter?.activeAfter !== undefined && meta.lastActiveAt < filter.activeAfter) continue;

        summaries.push({
          key: meta.key,
          agentId: meta.agentId,
          createdAt: meta.createdAt,
          lastActiveAt: meta.lastActiveAt,
          metadata: meta.metadata,
        });
      } catch {
        // Skip corrupted/unreadable meta files — don't crash the list
        continue;
      }
    }

    return summaries;
  }

  // ─── Archive ──────────────────────────────────────────────────────────────────

  /**
   * Move a session to the archive subdirectory.
   * The session's JSONL and meta files are both moved.
   * Throws if the session does not exist.
   *
   * CANONICAL LOG PRESERVATION: If an archived canonical log already exists for
   * this key (from a previous rotation), the current canonical is APPENDED to it
   * rather than overwriting. This ensures the canonical log truly is immutable and
   * accumulates across session rotations. Without this, each archive cycle would
   * silently destroy all prior canonical history for the same session key.
   */
  archive(key: string): void {
    const srcJsonl = this.jsonlPath(key);
    const srcMeta = this.metaPath(key);

    if (!fs.existsSync(srcMeta)) {
      throw new Error(`SessionStore: cannot archive session '${key}' — not found`);
    }

    const srcCanonical = this.canonicalPath(key);
    const dstJsonl = this.jsonlPath(key, this.archiveDir);
    const dstCanonical = this.canonicalPath(key, this.archiveDir);
    const dstMeta = this.metaPath(key, this.archiveDir);

    // Working JSONL and meta can be overwritten — they only hold current state
    if (fs.existsSync(srcJsonl)) fs.renameSync(srcJsonl, dstJsonl);
    fs.renameSync(srcMeta, dstMeta);

    // Canonical log: APPEND to existing archive to preserve full history
    if (fs.existsSync(srcCanonical)) {
      if (fs.existsSync(dstCanonical)) {
        // Append current canonical to existing archive canonical
        const currentData = fs.readFileSync(srcCanonical, 'utf-8');
        if (currentData.length > 0) {
          fs.appendFileSync(dstCanonical, currentData, 'utf-8');
        }
        fs.unlinkSync(srcCanonical);
      } else {
        // No prior archive — just move
        fs.renameSync(srcCanonical, dstCanonical);
      }
    }
  }

  // ─── Delete ───────────────────────────────────────────────────────────────────

  /**
   * Permanently delete a session. Use archive() for recoverable removal.
   * Silently ignores missing files (idempotent).
   */
  delete(key: string): void {
    const jsonlFilePath = this.jsonlPath(key);
    const canonicalFilePath = this.canonicalPath(key);
    const metaFilePath = this.metaPath(key);

    if (fs.existsSync(jsonlFilePath)) fs.unlinkSync(jsonlFilePath);
    if (fs.existsSync(canonicalFilePath)) fs.unlinkSync(canonicalFilePath);
    if (fs.existsSync(metaFilePath)) fs.unlinkSync(metaFilePath);
  }

  // ─── Canonical Log Access ──────────────────────────────────────────────────────

  /**
   * Read the full canonical (uncompacted) message history for a session.
   * Returns all messages ever appended, in chronological order.
   * Includes BOTH archived and current canonical logs, so history accumulated
   * across session rotations is returned as one continuous timeline.
   * Returns empty array if no canonical log exists (pre-migration sessions).
   */
  loadCanonical(key: string): SessionMessage[] {
    const messages: SessionMessage[] = [];

    // Load archived canonical first (older messages)
    const archiveCanonical = this.canonicalPath(key, this.archiveDir);
    if (fs.existsSync(archiveCanonical)) {
      messages.push(...this.readMessages(archiveCanonical));
    }

    // Then current canonical (newer messages)
    const currentCanonical = this.canonicalPath(key);
    if (fs.existsSync(currentCanonical)) {
      messages.push(...this.readMessages(currentCanonical));
    }

    return messages;
  }

  /**
   * Search the canonical log for messages matching a text query.
   * Simple case-insensitive substring match against message content.
   * Returns matching messages with their original timestamps and roles.
   *
   * Searches BOTH the current canonical log AND the archived canonical log,
   * so history accumulated across session rotations is fully searchable.
   *
   * For pre-migration sessions without canonical logs, falls back to
   * searching the working JSONL (which may be compacted).
   */
  searchCanonical(key: string, query: string, limit = 50): SessionMessage[] {
    // Collect all canonical file paths to search (archive first = chronological)
    const filePaths: string[] = [];

    const archiveCanonical = this.canonicalPath(key, this.archiveDir);
    if (fs.existsSync(archiveCanonical)) filePaths.push(archiveCanonical);

    const currentCanonical = this.canonicalPath(key);
    if (fs.existsSync(currentCanonical)) filePaths.push(currentCanonical);

    // Fallback: search working file for pre-migration sessions
    if (filePaths.length === 0) {
      const workingPath = this.jsonlPath(key);
      if (fs.existsSync(workingPath)) filePaths.push(workingPath);
    }

    if (filePaths.length === 0) return [];

    const queryLower = query.toLowerCase();
    const matches: SessionMessage[] = [];

    for (const filePath of filePaths) {
      if (matches.length >= limit) break;

      const raw = fs.readFileSync(filePath, 'utf-8');
      // Strip null bytes (dirty shutdown can leave \x00 padding at EOF)
      const cleaned = raw.replace(/\x00/g, '');
      const lines = cleaned.split('\n').filter(l => l.trim().length > 0);

      for (const line of lines) {
        if (matches.length >= limit) break;
        if (line.toLowerCase().includes(queryLower)) {
          try {
            matches.push(JSON.parse(line) as SessionMessage);
          } catch {
            // Skip malformed lines
          }
        }
      }
    }

    return matches;
  }

  // ─── Internals ────────────────────────────────────────────────────────────────

  private writeMeta(session: Session): void {
    const meta: MetaFile = {
      key: session.key,
      agentId: session.agentId,
      createdAt: session.createdAt,
      lastActiveAt: session.lastActiveAt,
      metadata: session.metadata,
    };
    fs.writeFileSync(this.metaPath(session.key), JSON.stringify(meta, null, 2), 'utf-8');
  }

  private readMeta(metaFilePath: string): MetaFile {
    const raw = fs.readFileSync(metaFilePath, 'utf-8');
    return JSON.parse(raw) as MetaFile;
  }

  private readMessages(jsonlFilePath: string): SessionMessage[] {
    if (!fs.existsSync(jsonlFilePath)) return [];

    const raw = fs.readFileSync(jsonlFilePath, 'utf-8');
    // Strip null bytes (dirty shutdown can leave \x00 padding at EOF)
    const cleaned = raw.replace(/\x00/g, '');
    const lines = cleaned.split('\n').filter(l => l.trim().length > 0);

    const messages: SessionMessage[] = [];
    for (let i = 0; i < lines.length; i++) {
      try {
        messages.push(JSON.parse(lines[i]) as SessionMessage);
      } catch {
        console.warn(
          `[SessionStore] Skipping corrupt line ${i + 1} in ${path.basename(jsonlFilePath)} ` +
          `(${lines[i].length} chars, starts: ${JSON.stringify(lines[i].slice(0, 80))})`
        );
      }
    }
    return messages;
  }
}
