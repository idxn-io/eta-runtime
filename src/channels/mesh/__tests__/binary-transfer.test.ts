/**
 * Tests for binary transfer over mesh WebSocket.
 *
 * Validates the spoke→hub binary file transfer pipeline:
 * 1. serveBinaryPayloads: replaces _binary nodes with stream server offers
 * 2. receiveBinaryPayloads: connects to stream, downloads binary, writes to temp file
 */

import { describe, it, expect, afterEach } from 'vitest';
import { existsSync, readFileSync, unlinkSync, rmdirSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { serveBinaryPayloads, receiveBinaryPayloads } from '../binary-transfer.js';
import type { StreamServer } from '../stream-server.js';

const BINARY_DIR = join(tmpdir(), 'eta-mesh-binary');

// Cleanup helpers
const streamsToClose: StreamServer[] = [];
const filesToClean: string[] = [];

afterEach(async () => {
  for (const s of streamsToClose) {
    await s.close().catch(() => {});
  }
  streamsToClose.length = 0;

  for (const f of filesToClean) {
    try { unlinkSync(f); } catch {}
  }
  filesToClean.length = 0;
});

describe('binary-transfer', () => {
  it('should pass through non-binary results unchanged', async () => {
    const input = {
      id: 'gen-123',
      text: 'hello world',
      duration: 5.5,
      nested: { foo: 'bar' },
    };

    const { result, servers } = await serveBinaryPayloads(input, '127.0.0.1');
    expect(servers).toHaveLength(0);
    expect(result).toEqual(input);
  });

  it('should replace _binary nodes with transfer offers', async () => {
    const input = {
      generation: { id: 'gen-123', text: 'hello' },
      audio: {
        _binary: true,
        contentType: 'audio/wav',
        data: Buffer.from('fake-wav-data').toString('base64'),
        sizeBytes: 13,
      },
    };

    const { result, servers } = await serveBinaryPayloads(input, '127.0.0.1');
    streamsToClose.push(...servers);

    expect(servers).toHaveLength(1);

    const res = result as any;
    expect(res.generation).toEqual({ id: 'gen-123', text: 'hello' });
    expect(res.audio._binaryTransfer).toBe(true);
    expect(res.audio.endpoint).toMatch(/^ws:\/\/127\.0\.0\.1:\d+\/stream\//);
    expect(res.audio.contentType).toBe('audio/wav');
    expect(res.audio.sizeBytes).toBe(13);
  });

  it('should handle multiple binary nodes', async () => {
    const input = {
      audio1: {
        _binary: true,
        contentType: 'audio/wav',
        data: Buffer.from('audio1').toString('base64'),
        sizeBytes: 6,
      },
      audio2: {
        _binary: true,
        contentType: 'audio/ogg',
        data: Buffer.from('audio2').toString('base64'),
        sizeBytes: 6,
      },
      metadata: { text: 'hello' },
    };

    const { result, servers } = await serveBinaryPayloads(input, '127.0.0.1');
    streamsToClose.push(...servers);

    expect(servers).toHaveLength(2);
    const res = result as any;
    expect(res.audio1._binaryTransfer).toBe(true);
    expect(res.audio2._binaryTransfer).toBe(true);
    expect(res.metadata).toEqual({ text: 'hello' });
  });

  it('should end-to-end: serve then receive binary payload', async () => {
    const testData = Buffer.from('This is test audio data for binary transfer');
    const input = {
      generation: { id: 'gen-456', duration: 3.2 },
      audio: {
        _binary: true,
        contentType: 'audio/wav',
        data: testData.toString('base64'),
        sizeBytes: testData.byteLength,
      },
    };

    // Spoke side: replace binary with stream servers
    const { result: spokeResult, servers } = await serveBinaryPayloads(input, '127.0.0.1');
    streamsToClose.push(...servers);

    // Hub side: connect to streams and download binaries
    const hubResult = await receiveBinaryPayloads(spokeResult, 'test-task') as any;

    // Verify the file was written
    expect(hubResult.generation).toEqual({ id: 'gen-456', duration: 3.2 });
    expect(hubResult.audio._file).toBeDefined();
    expect(hubResult.audio.contentType).toBe('audio/wav');
    expect(hubResult.audio.sizeBytes).toBe(testData.byteLength);

    // Verify actual file contents
    const filePath = hubResult.audio._file;
    filesToClean.push(filePath);
    expect(existsSync(filePath)).toBe(true);

    const fileData = readFileSync(filePath);
    expect(fileData.equals(testData)).toBe(true);
  }, 15_000);

  it('should handle large binary payloads (1MB)', async () => {
    const testData = Buffer.alloc(1024 * 1024, 0xAB); // 1MB
    const input = {
      audio: {
        _binary: true,
        contentType: 'audio/wav',
        data: testData.toString('base64'),
        sizeBytes: testData.byteLength,
      },
    };

    const { result: spokeResult, servers } = await serveBinaryPayloads(input, '127.0.0.1');
    streamsToClose.push(...servers);

    const hubResult = await receiveBinaryPayloads(spokeResult, 'large-test') as any;

    expect(hubResult.audio._file).toBeDefined();
    expect(hubResult.audio.sizeBytes).toBe(1024 * 1024);

    const fileData = readFileSync(hubResult.audio._file);
    filesToClean.push(hubResult.audio._file);
    expect(fileData.equals(testData)).toBe(true);
  }, 30_000);

  it('should handle binary in arrays', async () => {
    const input = {
      segments: [
        {
          _binary: true,
          contentType: 'audio/wav',
          data: Buffer.from('segment1').toString('base64'),
          sizeBytes: 8,
        },
        {
          _binary: true,
          contentType: 'audio/wav',
          data: Buffer.from('segment2').toString('base64'),
          sizeBytes: 8,
        },
      ],
    };

    const { result: spokeResult, servers } = await serveBinaryPayloads(input, '127.0.0.1');
    streamsToClose.push(...servers);
    expect(servers).toHaveLength(2);

    const hubResult = await receiveBinaryPayloads(spokeResult, 'array-test') as any;
    expect(hubResult.segments).toHaveLength(2);
    expect(hubResult.segments[0]._file).toBeDefined();
    expect(hubResult.segments[1]._file).toBeDefined();

    filesToClean.push(hubResult.segments[0]._file, hubResult.segments[1]._file);

    const data1 = readFileSync(hubResult.segments[0]._file);
    const data2 = readFileSync(hubResult.segments[1]._file);
    expect(data1.toString()).toBe('segment1');
    expect(data2.toString()).toBe('segment2');
  }, 15_000);

  it('should use correct file extension based on content type', async () => {
    const types = [
      { contentType: 'audio/wav', ext: '.wav' },
      { contentType: 'audio/ogg', ext: '.ogg' },
      { contentType: 'audio/mpeg', ext: '.mp3' },
      { contentType: 'application/zip', ext: '.zip' },
      { contentType: 'application/octet-stream', ext: '.bin' },
    ];

    for (const { contentType, ext } of types) {
      const input = {
        file: {
          _binary: true,
          contentType,
          data: Buffer.from('test').toString('base64'),
          sizeBytes: 4,
        },
      };

      const { result: spokeResult, servers } = await serveBinaryPayloads(input, '127.0.0.1');
      streamsToClose.push(...servers);

      const hubResult = await receiveBinaryPayloads(spokeResult, 'ext-test') as any;
      expect(hubResult.file._file).toContain(ext);
      filesToClean.push(hubResult.file._file);
    }
  }, 30_000);
});
