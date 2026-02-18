/**
 * src/voice/__tests__/transcriber.test.ts
 *
 * Tests for VoiceTranscriber.
 *
 * Coverage:
 *  ✓ transcribes audio — calls ffmpeg, passes PCM to pipeline, returns text
 *  ✓ accepts custom model ID in constructor
 *  ✓ pipeline is lazy — not loaded at construction, only on first transcribe()
 *  ✓ pipeline is cached — not re-loaded on subsequent calls
 *  ✓ cleans up temp OGG file on successful transcription
 *  ✓ cleans up temp OGG file even when ffmpeg exits with error
 *  ✓ cleans up temp OGG file even when ffmpeg spawn fails
 *  ✓ throws when ffmpeg exits with non-zero code
 *  ✓ throws when ffmpeg spawn fails (e.g. ENOENT)
 *  ✓ passes correct ffmpeg arguments (16kHz, mono, f32le)
 *  ✓ trims whitespace from transcription result
 *  ✓ does not cache failed pipeline loads
 *
 * All external I/O is mocked — no real ffmpeg, no real Whisper model.
 *
 * NOTE: vi.spyOn doesn't work on ESM module namespaces (non-configurable).
 * We use vi.mock factories for node:fs and node:child_process instead.
 */

import {
  describe, it, expect, vi, beforeEach,
} from 'vitest';
import { EventEmitter } from 'node:events';

// ─── Mock: @huggingface/transformers ─────────────────────────────────────────
//
// vi.mock is hoisted by vitest, so it intercepts dynamic import() calls
// inside transcriber.ts even though they happen inside a method.
//
// The factory returns an object matching what transcriber.ts imports.

const mockASRPipelineFn = vi.fn().mockResolvedValue({ text: ' Hello world ' });
const mockPipelineFactory = vi.fn().mockResolvedValue(mockASRPipelineFn);

vi.mock('@huggingface/transformers', () => ({
  pipeline: mockPipelineFactory,
}));

// ─── Mock: node:child_process ─────────────────────────────────────────────────

vi.mock('node:child_process', () => ({
  spawn: vi.fn(),
}));

// ─── Mock: node:fs ────────────────────────────────────────────────────────────
//
// Partially mock node:fs: spread the real module but override writeFileSync
// and unlinkSync so they don't perform any actual disk I/O in tests.
// vi.spyOn doesn't work on ESM module namespaces (they're non-configurable),
// so we use vi.mock with importOriginal instead.

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return {
    ...actual,
    writeFileSync: vi.fn(),
    unlinkSync: vi.fn(),
  };
});

// ─── Imports (after mock declarations) ───────────────────────────────────────

import * as fs from 'node:fs';
import { spawn } from 'node:child_process';
import { VoiceTranscriber } from '../transcriber.js';

const mockSpawn = vi.mocked(spawn);
const mockWriteFileSync = vi.mocked(fs.writeFileSync);
const mockUnlinkSync = vi.mocked(fs.unlinkSync);

// ─── Mock Process Factory ─────────────────────────────────────────────────────

/**
 * Build a fake ChildProcess that emits PCM data on stdout then closes.
 * Uses EventEmitter so the transcriber's event handlers attach properly.
 */
function makeMockProcess(options?: {
  /** PCM data to emit on stdout. Default: 400 bytes (100 float32 samples) */
  pcmData?: Buffer;
  /** Exit code to emit on 'close'. Default: 0 */
  exitCode?: number;
  /** If set, emit 'error' with this error instead of 'close' */
  spawnError?: Error;
}) {
  const proc = new EventEmitter();
  const stdout = new EventEmitter();
  const stderr = new EventEmitter();

  // Attach stdout/stderr as named properties (mirrors real ChildProcess shape)
  Object.assign(proc, { stdout, stderr });

  const exitCode = options?.exitCode ?? 0;
  const pcmData = options?.pcmData ?? Buffer.alloc(400, 0); // 100 float32 samples
  const spawnError = options?.spawnError;

  // Emit events on next tick to give the Promise handler time to register
  process.nextTick(() => {
    if (spawnError) {
      proc.emit('error', spawnError);
      return;
    }
    if (exitCode !== 0) {
      stderr.emit('data', Buffer.from('ffmpeg error detail'));
      proc.emit('close', exitCode);
      return;
    }
    // Success path: send PCM data then close
    stdout.emit('data', pcmData);
    proc.emit('close', 0);
  });

  return proc;
}

// ─── Test Setup ───────────────────────────────────────────────────────────────

beforeEach(() => {
  // Reset call counts between tests (mockClear preserves implementations)
  mockSpawn.mockClear();
  mockASRPipelineFn.mockClear();
  mockPipelineFactory.mockClear();
  mockWriteFileSync.mockClear();
  mockUnlinkSync.mockClear();

  // Default spawn: returns a successful mock process
  // Set after clear so it's always the active implementation going into each test
  mockSpawn.mockImplementation(() => makeMockProcess() as ReturnType<typeof spawn>);
});

// ─── Construction ─────────────────────────────────────────────────────────────

describe('VoiceTranscriber constructor', () => {
  it('does not load the pipeline at construction time', () => {
    new VoiceTranscriber();
    // Lazy loading: pipeline factory must NOT be called just by constructing
    expect(mockPipelineFactory).not.toHaveBeenCalled();
  });

  it('accepts a custom model ID', async () => {
    const transcriber = new VoiceTranscriber('Xenova/whisper-base');
    await transcriber.transcribe(Buffer.from('audio'));

    expect(mockPipelineFactory).toHaveBeenCalledWith(
      'automatic-speech-recognition',
      'Xenova/whisper-base',
    );
  });
});

// ─── Successful Transcription ─────────────────────────────────────────────────

describe('VoiceTranscriber.transcribe()', () => {
  it('calls ffmpeg with correct arguments (16kHz, mono, f32le)', async () => {
    const transcriber = new VoiceTranscriber();
    await transcriber.transcribe(Buffer.from('fake-ogg-data'));

    expect(mockSpawn).toHaveBeenCalledOnce();
    const call = mockSpawn.mock.calls[0] as unknown as [string, string[]];
    const [command, args] = call;
    expect(command).toBe('ffmpeg');
    expect(args).toContain('-ar');
    expect(args).toContain('16000');
    expect(args).toContain('-ac');
    expect(args).toContain('1');
    expect(args).toContain('-f');
    expect(args).toContain('f32le');
    expect(args).toContain('pipe:1');
  });

  it('writes audio buffer to a temp OGG file', async () => {
    const transcriber = new VoiceTranscriber();
    const audio = Buffer.from('ogg-audio-content');

    await transcriber.transcribe(audio);

    expect(mockWriteFileSync).toHaveBeenCalledOnce();
    const [tempPath, writtenData] = mockWriteFileSync.mock.calls[0] as [string, Buffer];
    expect(tempPath).toMatch(/eta-voice-.+\.ogg$/);
    expect(writtenData).toBe(audio);
  });

  it('passes PCM data and sampling_rate to the ASR pipeline', async () => {
    const pcmData = Buffer.alloc(400, 0); // 100 float32 samples
    mockSpawn.mockImplementationOnce(
      () => makeMockProcess({ pcmData }) as ReturnType<typeof spawn>,
    );

    const transcriber = new VoiceTranscriber();
    await transcriber.transcribe(Buffer.from('audio'));

    expect(mockASRPipelineFn).toHaveBeenCalledOnce();
    const [inputArg, optionsArg] = mockASRPipelineFn.mock.calls[0] as [unknown, unknown];

    expect(inputArg).toBeInstanceOf(Float32Array);
    expect((inputArg as Float32Array).length).toBe(100); // 400 bytes / 4 bytes per float
    expect(optionsArg).toMatchObject({ sampling_rate: 16000 });
  });

  it('returns transcribed text trimmed of whitespace', async () => {
    mockASRPipelineFn.mockResolvedValueOnce({ text: '   Hello world   ' });

    const transcriber = new VoiceTranscriber();
    const result = await transcriber.transcribe(Buffer.from('audio'));

    expect(result).toBe('Hello world');
  });

  it('cleans up temp OGG file after successful transcription', async () => {
    const transcriber = new VoiceTranscriber();
    await transcriber.transcribe(Buffer.from('audio'));

    const writtenPath = mockWriteFileSync.mock.calls[0][0] as string;
    expect(mockUnlinkSync).toHaveBeenCalledWith(writtenPath);
  });
});

// ─── Lazy / Cached Pipeline Loading ──────────────────────────────────────────

describe('VoiceTranscriber lazy loading', () => {
  it('loads the pipeline on first transcribe() call', async () => {
    const transcriber = new VoiceTranscriber();

    expect(mockPipelineFactory).not.toHaveBeenCalled();

    await transcriber.transcribe(Buffer.from('audio'));

    expect(mockPipelineFactory).toHaveBeenCalledOnce();
    expect(mockPipelineFactory).toHaveBeenCalledWith(
      'automatic-speech-recognition',
      'Xenova/whisper-tiny.en',
    );
  });

  it('caches the pipeline — does not re-load on subsequent calls', async () => {
    const transcriber = new VoiceTranscriber();

    await transcriber.transcribe(Buffer.from('audio1'));
    await transcriber.transcribe(Buffer.from('audio2'));

    // Pipeline factory called exactly once (first call only)
    expect(mockPipelineFactory).toHaveBeenCalledOnce();
    // But the ASR function itself ran twice
    expect(mockASRPipelineFn).toHaveBeenCalledTimes(2);
  });
});

// ─── Error Handling ───────────────────────────────────────────────────────────

describe('VoiceTranscriber error handling', () => {
  it('throws when ffmpeg exits with a non-zero code', async () => {
    mockSpawn.mockImplementationOnce(
      () => makeMockProcess({ exitCode: 1 }) as ReturnType<typeof spawn>,
    );

    const transcriber = new VoiceTranscriber();
    await expect(transcriber.transcribe(Buffer.from('audio'))).rejects.toThrow(
      /ffmpeg exited with code 1/,
    );
  });

  it('throws when ffmpeg spawn fails', async () => {
    mockSpawn.mockImplementationOnce(
      () => makeMockProcess({ spawnError: new Error('spawn ENOENT') }) as ReturnType<typeof spawn>,
    );

    const transcriber = new VoiceTranscriber();
    await expect(transcriber.transcribe(Buffer.from('audio'))).rejects.toThrow(
      /ffmpeg spawn failed.*ENOENT/,
    );
  });

  it('cleans up temp file even when ffmpeg exits with an error', async () => {
    mockSpawn.mockImplementationOnce(
      () => makeMockProcess({ exitCode: 1 }) as ReturnType<typeof spawn>,
    );

    const transcriber = new VoiceTranscriber();
    await expect(transcriber.transcribe(Buffer.from('audio'))).rejects.toThrow();

    const writtenPath = mockWriteFileSync.mock.calls[0][0] as string;
    expect(mockUnlinkSync).toHaveBeenCalledWith(writtenPath);
  });

  it('cleans up temp file even when ffmpeg spawn fails', async () => {
    mockSpawn.mockImplementationOnce(
      () => makeMockProcess({ spawnError: new Error('spawn ENOENT') }) as ReturnType<typeof spawn>,
    );

    const transcriber = new VoiceTranscriber();
    await expect(transcriber.transcribe(Buffer.from('audio'))).rejects.toThrow();

    const writtenPath = mockWriteFileSync.mock.calls[0][0] as string;
    expect(mockUnlinkSync).toHaveBeenCalledWith(writtenPath);
  });

  it('retries pipeline load on next call after a failed load', async () => {
    // First call: pipeline factory fails
    mockPipelineFactory.mockRejectedValueOnce(new Error('model download failed'));

    const transcriber = new VoiceTranscriber();

    await expect(transcriber.transcribe(Buffer.from('audio'))).rejects.toThrow(
      'model download failed',
    );

    // Second call: pipeline factory succeeds (default mock is still active)
    mockPipelineFactory.mockResolvedValueOnce(mockASRPipelineFn);
    const result = await transcriber.transcribe(Buffer.from('audio'));
    expect(result).toBe('Hello world');

    // Pipeline was attempted twice
    expect(mockPipelineFactory).toHaveBeenCalledTimes(2);
  });
});
