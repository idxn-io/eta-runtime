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

    if (fs.existsSync(srcJsonl)) fs.renameSync(srcJsonl, dstJsonl);
    if (fs.existsSync(srcCanonical)) fs.renameSync(srcCanonical, dstCanonical);
    fs.renameSync(srcMeta, dstMeta);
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
   * Returns empty array if no canonical log exists (pre-migration sessions).
   */
  loadCanonical(key: string): SessionMessage[] {
    const canonicalFilePath = this.canonicalPath(key);
    if (!fs.existsSync(canonicalFilePath)) return [];
    return this.readMessages(canonicalFilePath);
  }

  /**
   * Search the canonical log for messages matching a text query.
   * Simple case-insensitive substring match against message content.
   * Returns matching messages with their original timestamps and roles.
   *
   * For pre-migration sessions without canonical logs, falls back to
   * searching the working JSONL (which may be compacted).
   */
  searchCanonical(key: string, query: string, limit = 50): SessionMessage[] {
    let filePath = this.canonicalPath(key);
    if (!fs.existsSync(filePath)) {
      // Fallback: search working file for pre-migration sessions
      filePath = this.jsonlPath(key);
      if (!fs.existsSync(filePath)) return [];
    }

    const raw = fs.readFileSync(filePath, 'utf-8');
    // Strip null bytes (dirty shutdown can leave \x00 padding at EOF)
    const cleaned = raw.replace(/\x00/g, '');
    const lines = cleaned.split('\n').filter(l => l.trim().length > 0);
    const queryLower = query.toLowerCase();
    const matches: SessionMessage[] = [];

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
