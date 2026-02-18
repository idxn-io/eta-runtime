/**
 * src/voice/transcriber.ts
 *
 * VoiceTranscriber — converts OGG voice messages to text using Whisper.
 *
 * Pipeline:
 *   Buffer (audio/ogg) → ffmpeg → Float32Array (PCM 16kHz mono) → Whisper → string
 *
 * Design choices:
 * - Lazy model loading: the Whisper pipeline is NOT downloaded at boot time.
 *   The first call to transcribe() triggers the download (cached to disk by
 *   @huggingface/transformers thereafter).
 * - ffmpeg is used for OGG→PCM conversion. It is assumed to be installed on
 *   the host system. No new npm dependencies are needed.
 * - Temp files are always cleaned up in finally blocks — no leaked disk state.
 * - Dynamic import() for @huggingface/transformers ensures the heavy package
 *   is never loaded when voice transcription is disabled.
 *
 * ffmpeg invocation:
 *   ffmpeg -loglevel error -i <input.ogg> -ar 16000 -ac 1 -f f32le pipe:1
 *
 * The output is raw 32-bit float little-endian PCM at 16 kHz, mono.
 * This matches Whisper's expected input format exactly.
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';

const SOURCE = 'voice-transcriber';

// ─── Internal Types ───────────────────────────────────────────────────────────

/**
 * Minimal type for the automatic-speech-recognition pipeline returned by
 * @huggingface/transformers. We only use the fields we actually need.
 */
type ASRPipeline = (
  input: Float32Array | string,
  options?: { sampling_rate?: number },
) => Promise<{ text: string }>;

// ─── VoiceTranscriber ─────────────────────────────────────────────────────────

export class VoiceTranscriber {
  private readonly modelId: string;

  /**
   * Lazily-loaded Whisper pipeline.
   * Null until the first call to transcribe().
   */
  private asr: ASRPipeline | null = null;

  /**
   * @param modelId  HuggingFace model ID to use for ASR.
   *                 Default: 'Xenova/whisper-tiny.en' — fast, English-only.
   *                 For multilingual support: 'Xenova/whisper-base'
   */
  constructor(modelId = 'Xenova/whisper-tiny.en') {
    this.modelId = modelId;
  }

  // ─── Lazy Pipeline Loading ────────────────────────────────────────────────

  /**
   * Load the ASR pipeline on first use, then cache it.
   *
   * The dynamic import ensures @huggingface/transformers is not required at
   * module load time. On first call, the model weights are downloaded from
   * HuggingFace Hub and cached locally (handled by the transformers library).
   * Subsequent calls return the cached instance instantly.
   */
  private async loadPipeline(): Promise<ASRPipeline> {
    if (this.asr !== null) return this.asr;

    console.log(`[${SOURCE}] loading Whisper model: ${this.modelId} (first voice message)`);

    // Dynamic import — not evaluated until first voice message arrives.
    // This avoids loading the heavy transformers library at boot.
    const { pipeline } = await import('@huggingface/transformers');

    this.asr = (await pipeline(
      'automatic-speech-recognition',
      this.modelId,
    )) as unknown as ASRPipeline;

    console.log(`[${SOURCE}] Whisper model ready`);
    return this.asr;
  }

  // ─── OGG → PCM Conversion ─────────────────────────────────────────────────

  /**
   * Convert an OGG audio buffer to raw 32-bit float PCM at 16 kHz, mono.
   *
   * Writes the OGG data to a temp file (required by ffmpeg for format detection),
   * then pipes ffmpeg's output directly to memory. The temp file is always
   * deleted in the finally block.
   *
   * @param audioBuffer  Raw OGG bytes
   * @returns            Float32Array of PCM samples at 16 kHz, mono
   */
  private async oggToPcm(audioBuffer: Buffer): Promise<Float32Array> {
    const id = randomUUID();
    const oggPath = path.join(os.tmpdir(), `eta-voice-${id}.ogg`);

    // Write input to temp file — ffmpeg needs a seekable source for OGG
    fs.writeFileSync(oggPath, audioBuffer);

    try {
      return await new Promise<Float32Array>((resolve, reject) => {
        const stdoutChunks: Buffer[] = [];
        const stderrChunks: Buffer[] = [];

        const proc = spawn('ffmpeg', [
          '-loglevel', 'error',   // only print errors, not progress info
          '-i', oggPath,          // input file
          '-ar', '16000',         // resample to 16 kHz (Whisper requirement)
          '-ac', '1',             // downmix to mono
          '-f', 'f32le',          // output format: raw 32-bit float, little-endian
          'pipe:1',               // write to stdout
        ], {
          stdio: ['ignore', 'pipe', 'pipe'],
        });

        proc.stdout.on('data', (chunk: Buffer) => {
          stdoutChunks.push(chunk);
        });

        proc.stderr.on('data', (chunk: Buffer) => {
          // Collect stderr for error reporting. Not logged unless ffmpeg fails.
          stderrChunks.push(chunk);
        });

        proc.on('close', (code: number | null) => {
          if (code !== 0) {
            const errDetail = Buffer.concat(stderrChunks).toString('utf8').slice(0, 500);
            reject(new Error(`ffmpeg exited with code ${String(code)}: ${errDetail}`));
            return;
          }

          const raw = Buffer.concat(stdoutChunks);

          // Slice to a fresh ArrayBuffer to ensure proper alignment and
          // avoid sharing the underlying pool buffer across lifetimes.
          const arrayBuffer = raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength);
          const float32 = new Float32Array(arrayBuffer);

          resolve(float32);
        });

        proc.on('error', (err: Error) => {
          reject(new Error(`ffmpeg spawn failed: ${err.message}`));
        });
      });
    } finally {
      // Always clean up the temp OGG file, even on error
      try {
        fs.unlinkSync(oggPath);
      } catch {
        // Non-fatal: temp file may have already been deleted
      }
    }
  }

  // ─── Public API ───────────────────────────────────────────────────────────

  /**
   * Transcribe an OGG audio buffer to text.
   *
   * Converts the audio to PCM using ffmpeg, then runs Whisper inference.
   * The Whisper model is downloaded on first use and cached locally.
   *
   * @param audio  Raw audio bytes (OGG format from Telegram voice messages)
   * @returns      Transcribed text, trimmed of leading/trailing whitespace
   * @throws       If ffmpeg conversion fails or the model produces no output
   */
  async transcribe(audio: Buffer): Promise<string> {
    const pcm = await this.oggToPcm(audio);
    const asr = await this.loadPipeline();
    const result = await asr(pcm, { sampling_rate: 16000 });
    return result.text.trim();
  }
}
