#!/usr/bin/env python3
"""
memory-service.py — Out-of-process memory indexing and search service.

Replaces the in-process ONNX embedding worker with a standalone HTTP service.
Uses SQLite FTS5 for full-text search + sentence-transformers for vector search.

Protocol: JSON over HTTP on localhost (Unix socket planned).
Endpoints:
  POST /index     { path, content }           → index a file
  POST /index-all { files: [{path, content}] } → batch index
  POST /search    { query, maxResults, minScore } → hybrid search
  POST /reindex   { path, content }           → re-index a single file
  GET  /health                                → status check
  POST /shutdown                              → graceful shutdown

Architecture:
  - SQLite DB with two tables: chunks (FTS5) and vectors (embeddings)
  - sentence-transformers for embeddings (all-MiniLM-L6-v2, 384-dim)
  - Hybrid ranking: FTS5 BM25 score + cosine similarity, weighted blend
  - Model loads once on first search, stays warm
  - Process can be killed/restarted independently of the Eta runtime
"""

import json
import os
import re
import sqlite3
import sys
import hashlib
import signal
import numpy as np
from http.server import HTTPServer, BaseHTTPRequestHandler
from typing import Optional
import threading

# ─── Config ────────────────────────────────────────────────────────────────────

PORT = int(os.environ.get('MEMORY_SERVICE_PORT', '9321'))
DB_PATH = os.environ.get('MEMORY_DB_PATH', os.path.expanduser('~/.eta/memory.db'))
MODEL_NAME = 'all-MiniLM-L6-v2'
EMBEDDING_DIM = 384
MAX_CHUNK_CHARS = 1000
MIN_CHUNK_CHARS = 100
MAX_FILE_BYTES = 100 * 1024  # 100KB

# ─── Lazy Model Loading ───────────────────────────────────────────────────────

_model = None
_model_lock = threading.Lock()

def get_model():
    """Load the embedding model lazily on first use."""
    global _model
    if _model is not None:
        return _model
    with _model_lock:
        if _model is not None:
            return _model
        print(f'[memory-service] loading embedding model: {MODEL_NAME}', flush=True)
        from sentence_transformers import SentenceTransformer
        _model = SentenceTransformer(MODEL_NAME)
        print(f'[memory-service] model loaded', flush=True)
        return _model


def embed_texts(texts: list[str]) -> np.ndarray:
    """Embed a list of texts. Returns (N, 384) float32 array."""
    model = get_model()
    return model.encode(texts, normalize_embeddings=True, show_progress_bar=False)


# ─── Database ──────────────────────────────────────────────────────────────────

def init_db(db_path: str) -> sqlite3.Connection:
    """Create/open the SQLite database with FTS5 and vector tables."""
    os.makedirs(os.path.dirname(db_path), exist_ok=True)
    conn = sqlite3.connect(db_path, check_same_thread=False)
    conn.execute('PRAGMA journal_mode=WAL')
    conn.execute('PRAGMA synchronous=NORMAL')

    # Chunks table — stores raw text with line numbers
    conn.execute('''
        CREATE TABLE IF NOT EXISTS chunks (
            id TEXT PRIMARY KEY,
            path TEXT NOT NULL,
            start_line INTEGER NOT NULL,
            end_line INTEGER NOT NULL,
            text TEXT NOT NULL,
            file_hash TEXT NOT NULL
        )
    ''')

    # FTS5 virtual table for full-text search
    conn.execute('''
        CREATE VIRTUAL TABLE IF NOT EXISTS chunks_fts USING fts5(
            text, content=chunks, content_rowid=rowid
        )
    ''')

    # Triggers to keep FTS5 in sync
    conn.execute('''
        CREATE TRIGGER IF NOT EXISTS chunks_ai AFTER INSERT ON chunks BEGIN
            INSERT INTO chunks_fts(rowid, text) VALUES (new.rowid, new.text);
        END
    ''')
    conn.execute('''
        CREATE TRIGGER IF NOT EXISTS chunks_ad AFTER DELETE ON chunks BEGIN
            INSERT INTO chunks_fts(chunks_fts, rowid, text) VALUES('delete', old.rowid, old.text);
        END
    ''')
    conn.execute('''
        CREATE TRIGGER IF NOT EXISTS chunks_au AFTER UPDATE ON chunks BEGIN
            INSERT INTO chunks_fts(chunks_fts, rowid, text) VALUES('delete', old.rowid, old.text);
            INSERT INTO chunks_fts(rowid, text) VALUES (new.rowid, new.text);
        END
    ''')

    # Vectors table — stores embeddings as blobs
    conn.execute('''
        CREATE TABLE IF NOT EXISTS vectors (
            chunk_id TEXT PRIMARY KEY,
            embedding BLOB NOT NULL,
            FOREIGN KEY (chunk_id) REFERENCES chunks(id) ON DELETE CASCADE
        )
    ''')

    conn.execute('CREATE INDEX IF NOT EXISTS idx_chunks_path ON chunks(path)')
    conn.execute('CREATE INDEX IF NOT EXISTS idx_chunks_hash ON chunks(file_hash)')
    conn.commit()
    return conn


# ─── Chunking ──────────────────────────────────────────────────────────────────

def chunk_file(content: str) -> list[dict]:
    """Split content into chunks at paragraph boundaries."""
    if not content.strip():
        return []

    lines = content.split('\n')
    paragraphs = []
    chunk_start = 0
    in_blank = False

    for i in range(len(lines) + 1):
        line = lines[i] if i < len(lines) else ''
        is_blank = line.strip() == ''

        if is_blank and not in_blank and i > chunk_start:
            text = '\n'.join(lines[chunk_start:i]).strip()
            if text:
                paragraphs.append({
                    'text': text,
                    'start_line': chunk_start + 1,
                    'end_line': i
                })
            in_blank = True
        elif not is_blank:
            if in_blank:
                chunk_start = i
            in_blank = False

    if not in_blank and chunk_start < len(lines):
        text = '\n'.join(lines[chunk_start:]).strip()
        if text:
            paragraphs.append({
                'text': text,
                'start_line': chunk_start + 1,
                'end_line': len(lines)
            })

    # Merge short chunks
    merged = []
    for p in paragraphs:
        if merged and (len(merged[-1]['text']) < MIN_CHUNK_CHARS or len(p['text']) < MIN_CHUNK_CHARS):
            merged[-1]['text'] += '\n\n' + p['text']
            merged[-1]['end_line'] = p['end_line']
        else:
            merged.append(dict(p))

    # Split oversized chunks
    result = []
    for chunk in merged:
        if len(chunk['text']) > MAX_CHUNK_CHARS:
            text = chunk['text']
            offset = 0
            total_lines = chunk['end_line'] - chunk['start_line'] + 1
            while offset < len(text):
                end = min(offset + MAX_CHUNK_CHARS, len(text))
                sub = text[offset:end].strip()
                if sub:
                    start_frac = offset / max(len(text), 1)
                    end_frac = end / max(len(text), 1)
                    result.append({
                        'text': sub,
                        'start_line': chunk['start_line'] + int(start_frac * total_lines),
                        'end_line': min(chunk['start_line'] + int(end_frac * total_lines), chunk['end_line'])
                    })
                offset = end
        else:
            result.append(chunk)

    return [c for c in result if c['text'].strip()]


def hash_content(content: str) -> str:
    return hashlib.sha256(content.encode()).hexdigest()[:16]


# ─── Index Operations ─────────────────────────────────────────────────────────

def index_file(conn: sqlite3.Connection, path: str, content: str) -> int:
    """Index a single file. Returns chunk count."""
    if len(content.encode()) > MAX_FILE_BYTES:
        print(f'[memory-service] skipping large file ({len(content)} bytes): {path}', flush=True)
        return 0

    file_hash = hash_content(content)

    # Check if file is unchanged
    existing = conn.execute(
        'SELECT file_hash FROM chunks WHERE path = ? LIMIT 1', (path,)
    ).fetchone()
    if existing and existing[0] == file_hash:
        return conn.execute('SELECT COUNT(*) FROM chunks WHERE path = ?', (path,)).fetchone()[0]

    # Remove old chunks for this path
    conn.execute('DELETE FROM chunks WHERE path = ?', (path,))

    chunks = chunk_file(content)
    if not chunks:
        conn.commit()
        return 0

    # Insert chunks
    for chunk in chunks:
        chunk_id = f"{path}:{chunk['start_line']}-{chunk['end_line']}"
        conn.execute(
            'INSERT OR REPLACE INTO chunks (id, path, start_line, end_line, text, file_hash) VALUES (?, ?, ?, ?, ?, ?)',
            (chunk_id, path, chunk['start_line'], chunk['end_line'], chunk['text'], file_hash)
        )

    # Generate and store embeddings
    texts = [c['text'] for c in chunks]
    embeddings = embed_texts(texts)
    for i, chunk in enumerate(chunks):
        chunk_id = f"{path}:{chunk['start_line']}-{chunk['end_line']}"
        emb_blob = embeddings[i].astype(np.float32).tobytes()
        conn.execute(
            'INSERT OR REPLACE INTO vectors (chunk_id, embedding) VALUES (?, ?)',
            (chunk_id, emb_blob)
        )

    conn.commit()
    return len(chunks)


def search_hybrid(conn: sqlite3.Connection, query: str, max_results: int = 10, min_score: float = 0.3) -> list[dict]:
    """Hybrid search: FTS5 BM25 + vector cosine similarity."""
    results = {}

    # 1. FTS5 full-text search
    try:
        # Sanitize query for FTS5: quote each token to avoid syntax errors
        # (e.g. "brain-inspired" would be parsed as column reference without quoting)
        fts_query = ' OR '.join(f'"{token}"' for token in re.split(r'\s+', query.strip()) if token)
        fts_rows = conn.execute('''
            SELECT c.id, c.path, c.start_line, c.end_line, c.text, bm25(chunks_fts) as score
            FROM chunks_fts f
            JOIN chunks c ON c.rowid = f.rowid
            WHERE chunks_fts MATCH ?
            ORDER BY score
            LIMIT ?
        ''', (fts_query, max_results * 2)).fetchall()

        if fts_rows:
            # BM25 scores are negative (lower = better), normalize to 0-1
            scores = [abs(r[5]) for r in fts_rows]
            max_score = max(scores) if scores else 1
            for row in fts_rows:
                normalized = 1.0 - (abs(row[5]) / max_score) if max_score > 0 else 0.5
                results[row[0]] = {
                    'id': row[0],
                    'path': row[1],
                    'startLine': row[2],
                    'endLine': row[3],
                    'text': row[4],
                    'fts_score': normalized,
                    'vec_score': 0.0
                }
    except Exception as e:
        print(f'[memory-service] FTS search error: {e}', flush=True)

    # 2. Vector similarity search
    try:
        query_emb = embed_texts([query])[0]

        # Get all vectors (for small corpus this is fine; optimize later if needed)
        vec_rows = conn.execute('''
            SELECT v.chunk_id, v.embedding, c.path, c.start_line, c.end_line, c.text
            FROM vectors v
            JOIN chunks c ON c.id = v.chunk_id
        ''').fetchall()

        if vec_rows:
            for row in vec_rows:
                stored_emb = np.frombuffer(row[1], dtype=np.float32)
                # Cosine similarity (embeddings are already normalized)
                sim = float(np.dot(query_emb, stored_emb))

                chunk_id = row[0]
                if chunk_id in results:
                    results[chunk_id]['vec_score'] = sim
                elif sim >= min_score:
                    results[chunk_id] = {
                        'id': chunk_id,
                        'path': row[2],
                        'startLine': row[3],
                        'endLine': row[4],
                        'text': row[5],
                        'fts_score': 0.0,
                        'vec_score': sim
                    }
    except Exception as e:
        print(f'[memory-service] vector search error: {e}', flush=True)

    # 3. Hybrid ranking: weighted blend
    for r in results.values():
        # Weight: 40% FTS, 60% vector (semantic matters more for memory retrieval)
        r['score'] = 0.4 * r['fts_score'] + 0.6 * r['vec_score']

    # Filter and sort
    filtered = [r for r in results.values() if r['score'] >= min_score]
    filtered.sort(key=lambda x: x['score'], reverse=True)

    # Clean up internal scores before returning
    for r in filtered:
        del r['fts_score']
        del r['vec_score']

    return filtered[:max_results]


# ─── HTTP Handler ──────────────────────────────────────────────────────────────

class MemoryHandler(BaseHTTPRequestHandler):
    conn: sqlite3.Connection = None  # set in main()

    def log_message(self, format, *args):
        # Suppress default request logging
        pass

    def _respond(self, status: int, data: dict):
        body = json.dumps(data).encode()
        self.send_response(status)
        self.send_header('Content-Type', 'application/json')
        self.send_header('Content-Length', str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def _read_body(self) -> dict:
        length = int(self.headers.get('Content-Length', 0))
        if length == 0:
            return {}
        return json.loads(self.rfile.read(length))

    def do_GET(self):
        if self.path == '/health':
            chunk_count = self.conn.execute('SELECT COUNT(*) FROM chunks').fetchone()[0]
            file_count = len(set(r[0] for r in self.conn.execute('SELECT DISTINCT path FROM chunks').fetchall()))
            self._respond(200, {
                'status': 'ok',
                'files': file_count,
                'chunks': chunk_count,
                'model_loaded': _model is not None,
                'db_path': DB_PATH
            })
        else:
            self._respond(404, {'error': 'not found'})

    def do_POST(self):
        try:
            body = self._read_body()

            if self.path == '/index':
                path = body.get('path', '')
                content = body.get('content', '')
                if not path:
                    self._respond(400, {'error': 'path required'})
                    return
                chunks = index_file(self.conn, path, content)
                self._respond(200, {'indexed': True, 'path': path, 'chunks': chunks})

            elif self.path == '/index-all':
                files = body.get('files', [])
                total_files = 0
                total_chunks = 0
                for f in files:
                    chunks = index_file(self.conn, f['path'], f['content'])
                    total_files += 1
                    total_chunks += chunks
                self._respond(200, {'files': total_files, 'chunks': total_chunks})

            elif self.path == '/search':
                query = body.get('query', '')
                max_results = body.get('maxResults', 10)
                min_score = body.get('minScore', 0.3)
                if not query.strip():
                    self._respond(400, {'error': 'query required'})
                    return
                results = search_hybrid(self.conn, query, max_results, min_score)
                self._respond(200, {'results': results})

            elif self.path == '/reindex':
                path = body.get('path', '')
                content = body.get('content', '')
                if not path:
                    self._respond(400, {'error': 'path required'})
                    return
                self.conn.execute('DELETE FROM chunks WHERE path = ?', (path,))
                self.conn.commit()
                chunks = index_file(self.conn, path, content)
                self._respond(200, {'reindexed': True, 'path': path, 'chunks': chunks})

            elif self.path == '/shutdown':
                self._respond(200, {'status': 'shutting down'})
                threading.Thread(target=lambda: os.kill(os.getpid(), signal.SIGTERM)).start()

            else:
                self._respond(404, {'error': 'not found'})

        except Exception as e:
            print(f'[memory-service] error: {e}', flush=True)
            self._respond(500, {'error': str(e)})


# ─── Main ──────────────────────────────────────────────────────────────────────

def main():
    conn = init_db(DB_PATH)
    MemoryHandler.conn = conn

    server = HTTPServer(('127.0.0.1', PORT), MemoryHandler)
    print(f'[memory-service] listening on http://127.0.0.1:{PORT}', flush=True)
    print(f'[memory-service] database: {DB_PATH}', flush=True)

    def shutdown(sig, frame):
        print(f'[memory-service] shutting down (signal {sig})', flush=True)
        server.shutdown()
        conn.close()
        sys.exit(0)

    signal.signal(signal.SIGTERM, shutdown)
    signal.signal(signal.SIGINT, shutdown)

    try:
        server.serve_forever()
    except KeyboardInterrupt:
        shutdown(None, None)


if __name__ == '__main__':
    main()
