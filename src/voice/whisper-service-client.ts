/**
 * src/voice/whisper-service-client.ts
 *
 * HTTP client for the out-of-process Whisper service (whisper-service.py).
 *
 * Replaces the in-process ONNX Whisper transcriber with HTTP calls to a
 * standalone Python service that handles audio transcription.
 *
 * The service runs as a systemd user unit (eta-whisper.service) on localhost:9322.
 * Uses faster-whisper (CTranslate2) for efficient CPU inference.
 *
 * Protocol: multipart/form-data for audio upload, JSON responses.
 */

const DEFAULT_BASE_URL = 'http://127.0.0.1:9322';
const TRANSCRIBE_TIMEOUT_MS = 60_000; // 60s — model may cold-start on first request

export class WhisperServiceClient {
  private readonly baseUrl: string;

  constructor(baseUrl?: string) {
    this.baseUrl = baseUrl ?? DEFAULT_BASE_URL;
  }

  /**
   * Check if the whisper service is reachable.
   */
  async isAvailable(): Promise<boolean> {
    try {
      const res = await globalThis.fetch(`${this.baseUrl}/health`, {
        signal: AbortSignal.timeout(5_000),
      });
      if (!res.ok) return false;
      const data = await res.json() as { status: string };
      return data.status === 'ok';
    } catch {
      return false;
    }
  }

  /**
   * Transcribe an OGG audio buffer to text.
   *
   * Sends the raw audio as multipart/form-data to the whisper service.
   * The service handles OGG→WAV conversion and Whisper inference.
   *
   * @param audio  Raw audio bytes (OGG format from Telegram voice messages)
   * @returns      Transcribed text, trimmed
   * @throws       If the service is unavailable or transcription fails
   */
  async transcribe(audio: Buffer): Promise<string> {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), TRANSCRIBE_TIMEOUT_MS);

    try {
      // Send raw binary body with Content-Type header.
      // The service detects non-multipart and reads raw bytes directly.
      const response = await globalThis.fetch(`${this.baseUrl}/transcribe`, {
        method: 'POST',
        body: audio as unknown as BodyInit,
        headers: {
          'Content-Type': 'audio/ogg',
          'Content-Length': String(audio.length),
        },
        signal: controller.signal,
      });

      if (!response.ok) {
        const text = await response.text().catch(() => 'unknown');
        throw new Error(`Whisper service error: HTTP ${response.status}: ${text}`);
      }

      const data = await response.json() as { text: string };
      return data.text.trim();
    } finally {
      clearTimeout(timeout);
    }
  }
}
