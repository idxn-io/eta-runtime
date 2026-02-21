#!/usr/bin/env python3
"""
whisper-service.py — Out-of-process voice transcription service.

Replaces the in-process ONNX Whisper with a standalone HTTP service.
Uses faster-whisper (CTranslate2 backend) for efficient CPU inference.

Falls back to openai-whisper if faster-whisper is not available.

Protocol: JSON + multipart over HTTP on localhost.
Endpoints:
  POST /transcribe   multipart: audio file → { text }
  GET  /health       → { status, model, model_loaded }
  POST /shutdown     → graceful shutdown

Architecture:
  - Model loads lazily on first transcription request
  - Process can be killed/restarted independently of the Eta runtime
  - ffmpeg handles audio format conversion (OGG → WAV)
"""

import json
import os
import sys
import signal
import tempfile
import subprocess
import threading
from http.server import HTTPServer, BaseHTTPRequestHandler
from typing import Optional
import io

# ─── Config ────────────────────────────────────────────────────────────────────

PORT = int(os.environ.get('WHISPER_SERVICE_PORT', '9322'))
MODEL_SIZE = os.environ.get('WHISPER_MODEL_SIZE', 'small.en')
DEVICE = os.environ.get('WHISPER_DEVICE', 'cpu')
COMPUTE_TYPE = os.environ.get('WHISPER_COMPUTE_TYPE', 'int8')  # int8 for CPU efficiency

# ─── Lazy Model Loading ───────────────────────────────────────────────────────

_model = None
_model_lock = threading.Lock()
_backend = None  # 'faster-whisper' or 'whisper'


def get_model():
    """Load the Whisper model lazily on first use."""
    global _model, _backend
    if _model is not None:
        return _model, _backend

    with _model_lock:
        if _model is not None:
            return _model, _backend

        # Try faster-whisper first (CTranslate2 backend — much faster on CPU)
        try:
            from faster_whisper import WhisperModel
            print(f'[whisper-service] loading faster-whisper model: {MODEL_SIZE} (device={DEVICE}, compute={COMPUTE_TYPE})', flush=True)
            _model = WhisperModel(MODEL_SIZE, device=DEVICE, compute_type=COMPUTE_TYPE)
            _backend = 'faster-whisper'
            print(f'[whisper-service] model loaded (faster-whisper)', flush=True)
            return _model, _backend
        except ImportError:
            pass

        # Fall back to openai-whisper
        try:
            import whisper
            print(f'[whisper-service] loading openai-whisper model: {MODEL_SIZE}', flush=True)
            _model = whisper.load_model(MODEL_SIZE)
            _backend = 'whisper'
            print(f'[whisper-service] model loaded (openai-whisper)', flush=True)
            return _model, _backend
        except ImportError:
            pass

        raise RuntimeError('Neither faster-whisper nor openai-whisper is installed. '
                          'Install one: pip install faster-whisper  OR  pip install openai-whisper')


def transcribe_audio(audio_path: str) -> str:
    """Transcribe an audio file to text."""
    model, backend = get_model()

    if backend == 'faster-whisper':
        segments, info = model.transcribe(audio_path, beam_size=5)
        text = ' '.join(segment.text for segment in segments).strip()
        return text
    elif backend == 'whisper':
        result = model.transcribe(audio_path)
        return result['text'].strip()
    else:
        raise RuntimeError(f'Unknown backend: {backend}')


def convert_to_wav(input_data: bytes) -> str:
    """Convert audio bytes to WAV using ffmpeg. Returns path to temp WAV file."""
    # Write input to temp file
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


# ─── Multipart Parser (minimal) ───────────────────────────────────────────────

def parse_multipart(content_type: str, body: bytes) -> dict:
    """Parse a simple multipart/form-data request. Returns dict of field_name → bytes."""
    # Extract boundary
    parts = content_type.split('boundary=')
    if len(parts) < 2:
        raise ValueError('No boundary in content-type')
    boundary = parts[1].strip().encode()
    if boundary.startswith(b'"') and boundary.endswith(b'"'):
        boundary = boundary[1:-1]

    # Split on boundary
    chunks = body.split(b'--' + boundary)
    fields = {}

    for chunk in chunks:
        chunk = chunk.strip()
        if not chunk or chunk == b'--':
            continue

        # Split headers from body
        if b'\r\n\r\n' in chunk:
            header_part, file_data = chunk.split(b'\r\n\r\n', 1)
        elif b'\n\n' in chunk:
            header_part, file_data = chunk.split(b'\n\n', 1)
        else:
            continue

        # Strip trailing \r\n from file_data
        if file_data.endswith(b'\r\n'):
            file_data = file_data[:-2]

        # Extract field name from Content-Disposition
        header_str = header_part.decode('utf-8', errors='replace')
        name = None
        for line in header_str.split('\n'):
            if 'Content-Disposition' in line and 'name=' in line:
                # Extract name="fieldname"
                for part in line.split(';'):
                    part = part.strip()
                    if part.startswith('name='):
                        name = part[5:].strip('"').strip("'")
                        break

        if name:
            fields[name] = file_data

    return fields


# ─── HTTP Handler ──────────────────────────────────────────────────────────────

class WhisperHandler(BaseHTTPRequestHandler):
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

    def do_GET(self):
        if self.path == '/health':
            self._respond(200, {
                'status': 'ok',
                'model': MODEL_SIZE,
                'model_loaded': _model is not None,
                'backend': _backend or 'not loaded',
                'device': DEVICE,
            })
        else:
            self._respond(404, {'error': 'not found'})

    def do_POST(self):
        try:
            if self.path == '/transcribe':
                content_type = self.headers.get('Content-Type', '')
                content_length = int(self.headers.get('Content-Length', 0))

                if content_length == 0:
                    self._respond(400, {'error': 'no audio data'})
                    return

                body = self.rfile.read(content_length)

                # Handle multipart/form-data
                if 'multipart/form-data' in content_type:
                    fields = parse_multipart(content_type, body)
                    audio_data = fields.get('audio') or fields.get('file')
                    if not audio_data:
                        self._respond(400, {'error': 'no audio field in multipart'})
                        return
                else:
                    # Raw binary audio
                    audio_data = body

                # Convert to WAV
                wav_path = convert_to_wav(audio_data)
                try:
                    text = transcribe_audio(wav_path)
                    self._respond(200, {'text': text})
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
            print(f'[whisper-service] error: {e}', flush=True)
            import traceback
            traceback.print_exc()
            self._respond(500, {'error': str(e)})


# ─── Main ──────────────────────────────────────────────────────────────────────

def main():
    server = HTTPServer(('127.0.0.1', PORT), WhisperHandler)
    print(f'[whisper-service] listening on http://127.0.0.1:{PORT}', flush=True)
    print(f'[whisper-service] model: {MODEL_SIZE} (loads on first request)', flush=True)

    def shutdown(sig, frame):
        print(f'[whisper-service] shutting down (signal {sig})', flush=True)
        server.shutdown()
        sys.exit(0)

    signal.signal(signal.SIGTERM, shutdown)
    signal.signal(signal.SIGINT, shutdown)

    try:
        server.serve_forever()
    except KeyboardInterrupt:
        shutdown(None, None)


if __name__ == '__main__':
    main()
