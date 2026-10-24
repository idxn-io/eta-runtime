#!/usr/bin/env python3
"""
whistle-service.py — Voice transcription service using Cactus Whistle.

Drop-in replacement for whisper-service.py. Same HTTP protocol, same endpoints.
Uses Whistle (16.9MB) instead of faster-whisper (~500MB).

Key advantages:
  - 30x smaller model
  - Keyword biasing for domain-specific vocabulary
  - Word-level timestamps with confidence scores
  - Shares engine with Needle LLM

Limitations:
  - 30-second max per clip (chunked automatically for longer audio)

Protocol (same as whisper-service.py):
  POST /transcribe   raw audio bytes → { text, words?, language }
  GET  /health       → { status, model, backend, device }
  POST /shutdown     → graceful shutdown

Environment:
  WHISTLE_SERVICE_PORT  — HTTP port (default: 9322)
  WHISTLE_KEYWORDS_FILE — path to keywords file, one per line (default: ~/.eta/whistle-keywords.txt)
  NEEDLE_TELEMETRY      — set to 0 to disable telemetry
"""

import json
import os
import sys
import signal
import tempfile
import subprocess
import threading
import time
from http.server import HTTPServer, BaseHTTPRequestHandler
from typing import Optional, List

os.environ.setdefault('NEEDLE_TELEMETRY', '0')

# ─── Config ────────────────────────────────────────────────────────────────────

PORT = int(os.environ.get('WHISTLE_SERVICE_PORT', os.environ.get('WHISPER_SERVICE_PORT', '9322')))
KEYWORDS_FILE = os.environ.get('WHISTLE_KEYWORDS_FILE',
                               os.path.expanduser('~/.eta/whistle-keywords.txt'))
MAX_CHUNK_SECONDS = 30
OVERLAP_SECONDS = 1  # overlap between chunks to avoid word splits

# ─── Keywords ──────────────────────────────────────────────────────────────────

_keywords: List[str] = []
_keywords_mtime: float = 0


def load_keywords() -> List[str]:
    """Load keywords from file, with mtime-based caching."""
    global _keywords, _keywords_mtime

    if not os.path.exists(KEYWORDS_FILE):
        return _keywords

    try:
        mtime = os.path.getmtime(KEYWORDS_FILE)
        if mtime == _keywords_mtime:
            return _keywords

        with open(KEYWORDS_FILE, 'r') as f:
            lines = [line.strip() for line in f if line.strip() and not line.startswith('#')]
        _keywords = lines
        _keywords_mtime = mtime
        print(f'[whistle-service] loaded {len(lines)} keywords from {KEYWORDS_FILE}', flush=True)
    except Exception as e:
        print(f'[whistle-service] warning: failed to load keywords: {e}', flush=True)

    return _keywords


# ─── Lazy Model Loading ───────────────────────────────────────────────────────

_model = None
_model_lock = threading.Lock()


def get_model():
    """Load the Whistle model lazily on first use."""
    global _model
    if _model is not None:
        return _model

    with _model_lock:
        if _model is not None:
            return _model

        import needle
        print('[whistle-service] loading Whistle model...', flush=True)
        _model = needle.Whistle()
        print('[whistle-service] Whistle model ready', flush=True)
        return _model


# ─── Audio Processing ──────────────────────────────────────────────────────────

def ogg_to_wav(input_data: bytes) -> str:
    """Convert audio bytes to 16kHz mono WAV using ffmpeg. Returns path to temp WAV."""
    with tempfile.NamedTemporaryFile(suffix='.ogg', delete=False) as f:
        f.write(input_data)
        input_path = f.name

    output_path = input_path.replace('.ogg', '.wav')

    try:
        result = subprocess.run([
            'ffmpeg', '-loglevel', 'error',
            '-i', input_path,
            '-ar', '16000',
            '-ac', '1',
            '-f', 'wav',
            output_path
        ], capture_output=True, timeout=30)

        if result.returncode != 0:
            raise RuntimeError(f'ffmpeg failed: {result.stderr.decode()[:500]}')

        return output_path
    finally:
        try:
            os.unlink(input_path)
        except OSError:
            pass


def get_audio_duration(wav_path: str) -> float:
    """Get duration of a WAV file in seconds using ffprobe."""
    result = subprocess.run([
        'ffprobe', '-v', 'quiet',
        '-show_entries', 'format=duration',
        '-of', 'default=noprint_wrappers=1:nokey=1',
        wav_path
    ], capture_output=True, timeout=10)

    if result.returncode != 0:
        raise RuntimeError(f'ffprobe failed: {result.stderr.decode()[:200]}')

    return float(result.stdout.decode().strip())


def split_audio(wav_path: str, chunk_seconds: int = MAX_CHUNK_SECONDS,
                overlap: int = OVERLAP_SECONDS) -> List[str]:
    """Split a WAV file into chunks of chunk_seconds with overlap. Returns paths."""
    duration = get_audio_duration(wav_path)

    if duration <= chunk_seconds:
        return [wav_path]

    chunks = []
    start = 0.0
    idx = 0

    while start < duration:
        chunk_path = wav_path.replace('.wav', f'-chunk{idx}.wav')
        end = min(start + chunk_seconds, duration)

        result = subprocess.run([
            'ffmpeg', '-loglevel', 'error',
            '-i', wav_path,
            '-ss', str(start),
            '-t', str(chunk_seconds),
            '-ar', '16000', '-ac', '1', '-f', 'wav',
            chunk_path
        ], capture_output=True, timeout=30)

        if result.returncode != 0:
            raise RuntimeError(f'ffmpeg chunk split failed: {result.stderr.decode()[:200]}')

        chunks.append(chunk_path)
        start += chunk_seconds - overlap
        idx += 1

    return chunks


def transcribe_audio(wav_path: str) -> dict:
    """Transcribe a WAV file using Whistle, with automatic chunking for >30s audio."""
    import needle

    keywords = load_keywords()
    duration = get_audio_duration(wav_path)

    if duration <= MAX_CHUNK_SECONDS:
        # Single pass
        result = needle.transcribe(wav_path, keywords=keywords or None,
                                   word_timestamps=True)
        return result

    # Chunk and concatenate
    chunks = split_audio(wav_path)
    all_text = []
    all_words = []
    time_offset = 0.0

    try:
        for i, chunk_path in enumerate(chunks):
            result = needle.transcribe(chunk_path, keywords=keywords or None,
                                       word_timestamps=True)
            text = result.get('text', '').strip()
            if text:
                all_text.append(text)

            # Adjust word timestamps by offset
            if 'words' in result:
                for w in result['words']:
                    all_words.append({
                        'word': w['word'],
                        'start': w['start'] + time_offset,
                        'end': w['end'] + time_offset,
                        'probability': w['probability'],
                    })

            chunk_duration = get_audio_duration(chunk_path)
            time_offset += chunk_duration - OVERLAP_SECONDS
    finally:
        # Clean up chunk files (but not the original)
        for chunk_path in chunks:
            if chunk_path != wav_path:
                try:
                    os.unlink(chunk_path)
                except OSError:
                    pass

    return {
        'text': ' '.join(all_text),
        'language': 'en',
        'words': all_words,
        'chunked': True,
        'chunks': len(chunks),
    }


# ─── HTTP Handler ──────────────────────────────────────────────────────────────

class WhistleHandler(BaseHTTPRequestHandler):
    """HTTP handler matching whisper-service.py protocol."""

    def log_message(self, format, *args):
        """Suppress default access logging."""
        pass

    def _respond(self, code: int, data: dict):
        body = json.dumps(data).encode('utf-8')
        self.send_response(code)
        self.send_header('Content-Type', 'application/json')
        self.send_header('Content-Length', str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        if self.path == '/health':
            self._respond(200, {
                'status': 'ok',
                'model': 'whistle',
                'model_size': '16.9MB',
                'model_loaded': _model is not None,
                'backend': 'cactus-needle',
                'device': 'cpu',
                'keywords_loaded': len(_keywords),
            })
        else:
            self._respond(404, {'error': 'not found'})

    def do_POST(self):
        try:
            content_length = int(self.headers.get('Content-Length', 0))
            if content_length == 0:
                self._respond(400, {'error': 'empty body'})
                return

            body = self.rfile.read(content_length)

            if self.path == '/transcribe':
                content_type = self.headers.get('Content-Type', '')

                if 'multipart' in content_type:
                    # Parse multipart form data
                    fields = parse_multipart(content_type, body)
                    audio_data = fields.get('audio') or fields.get('file')
                    if not audio_data:
                        self._respond(400, {'error': 'no audio field in multipart'})
                        return
                else:
                    audio_data = body

                # Convert to WAV
                wav_path = ogg_to_wav(audio_data)
                try:
                    start = time.time()
                    result = transcribe_audio(wav_path)
                    elapsed_ms = (time.time() - start) * 1000

                    response = {
                        'text': result.get('text', ''),
                    }

                    # Include optional fields if present
                    if 'language' in result:
                        response['language'] = result['language']
                    if 'words' in result:
                        response['words'] = result['words']
                    if result.get('chunked'):
                        response['chunked'] = True
                        response['chunks'] = result['chunks']

                    response['elapsed_ms'] = round(elapsed_ms, 1)

                    print(f'[whistle-service] transcribed {len(audio_data)} bytes '
                          f'in {elapsed_ms:.0f}ms: "{result.get("text", "")[:80]}..."',
                          flush=True)

                    self._respond(200, response)
                finally:
                    try:
                        os.unlink(wav_path)
                    except OSError:
                        pass

            elif self.path == '/shutdown':
                self._respond(200, {'status': 'shutting down'})
                threading.Thread(target=lambda: os.kill(os.getpid(), signal.SIGTERM)).start()

            else:
                self._respond(404, {'error': 'not found'})

        except Exception as e:
            print(f'[whistle-service] error: {e}', flush=True)
            import traceback
            traceback.print_exc()
            self._respond(500, {'error': str(e)})


# ─── Multipart Parser ─────────────────────────────────────────────────────────

def parse_multipart(content_type: str, body: bytes) -> dict:
    """Parse a simple multipart/form-data request."""
    parts = content_type.split('boundary=')
    if len(parts) < 2:
        raise ValueError('No boundary in content-type')
    boundary = parts[1].strip().encode()
    if boundary.startswith(b'"') and boundary.endswith(b'"'):
        boundary = boundary[1:-1]

    chunks = body.split(b'--' + boundary)
    fields = {}

    for chunk in chunks:
        if b'Content-Disposition' not in chunk:
            continue
        header_end = chunk.find(b'\r\n\r\n')
        if header_end < 0:
            continue
        header = chunk[:header_end].decode('utf-8', 'replace')
        data = chunk[header_end + 4:]
        if data.endswith(b'\r\n'):
            data = data[:-2]

        name_start = header.find('name="')
        if name_start >= 0:
            name_start += 6
            name_end = header.find('"', name_start)
            name = header[name_start:name_end]
            fields[name] = data

    return fields


# ─── Main ──────────────────────────────────────────────────────────────────────

def main():
    # Pre-load keywords
    load_keywords()

    # Pre-load model in background
    def preload():
        try:
            get_model()
        except Exception as e:
            print(f'[whistle-service] preload error: {e}', flush=True)

    threading.Thread(target=preload, daemon=True).start()

    server = HTTPServer(('127.0.0.1', PORT), WhistleHandler)
    print(f'[whistle-service] listening on 127.0.0.1:{PORT}', flush=True)

    def shutdown(sig, frame):
        print('[whistle-service] shutting down', flush=True)
        server.shutdown()

    signal.signal(signal.SIGTERM, shutdown)
    signal.signal(signal.SIGINT, shutdown)

    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()
        print('[whistle-service] stopped', flush=True)


if __name__ == '__main__':
    main()
