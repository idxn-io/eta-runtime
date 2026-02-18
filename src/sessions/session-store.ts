/**
 * src/sessions/session-store.ts
 *
 * JSONL-based persistence layer for µOrchestrator sessions.
 *
 * Storage layout:
 *   <sessionsDir>/
 *     <safe_key>.jsonl         — one JSON line per message, append-only
 *     <safe_key>.meta.json     — session metadata + header (rewritten on save)
 *   <sessionsDir>/archive/
 *     <safe_key>.jsonl         — archived sessions (moved, not deleted)
 *     <safe_key>.meta.json
 *
 * Key design decisions:
 * - addMessage is append-only: O(1) write, no lock contention with reads
 * - save() does a full rewrite — only called after compaction
 * - Colons in session keys are replaced with underscores for filesystem safety
 * - Meta sidecar is kept separate so the JSONL file is a clean message log
 * - list() reads only meta sidecars (cheap); never loads full message arrays
 * - Errors thrown (not swallowed) — callers decide how to handle persistence failures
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
    // Create an empty JSONL file to mark the session as existing
    fs.writeFileSync(this.jsonlPath(key), '', 'utf-8');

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
   * Append a single message to the session's JSONL file.
   * O(1) — opens the file in append mode, writes one line, closes.
   * Does NOT update the meta sidecar — the caller (SessionManager) handles that.
   */
  append(key: string, message: SessionMessage): void {
    const jsonlFilePath = this.jsonlPath(key);
    if (!fs.existsSync(jsonlFilePath)) {
      throw new Error(`SessionStore: session '${key}' does not exist`);
    }

    const line = JSON.stringify(message) + '\n';
    fs.appendFileSync(jsonlFilePath, line, 'utf-8');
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
   * Fully rewrite a session's JSONL file and metadata.
   * Called only after compaction — regular message additions use append().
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

    const dstJsonl = this.jsonlPath(key, this.archiveDir);
    const dstMeta = this.metaPath(key, this.archiveDir);

    if (fs.existsSync(srcJsonl)) fs.renameSync(srcJsonl, dstJsonl);
    fs.renameSync(srcMeta, dstMeta);
  }

  // ─── Delete ───────────────────────────────────────────────────────────────────

  /**
   * Permanently delete a session. Use archive() for recoverable removal.
   * Silently ignores missing files (idempotent).
   */
  delete(key: string): void {
    const jsonlFilePath = this.jsonlPath(key);
    const metaFilePath = this.metaPath(key);

    if (fs.existsSync(jsonlFilePath)) fs.unlinkSync(jsonlFilePath);
    if (fs.existsSync(metaFilePath)) fs.unlinkSync(metaFilePath);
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
    const lines = raw.split('\n').filter(l => l.trim().length > 0);

    return lines.map(line => JSON.parse(line) as SessionMessage);
  }
}
