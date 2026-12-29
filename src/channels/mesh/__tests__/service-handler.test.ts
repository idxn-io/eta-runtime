import { describe, test, expect, beforeAll, afterAll } from 'vitest';
import { createServer, type Server, type IncomingMessage, type ServerResponse } from 'node:http';
import { createVoiceboxHandler, createServiceHandlers } from '../service-handler.js';
import type { MeshServiceConfig } from '../types.js';

// ── Mock Voicebox Server ──────────────────────────────────────────────────────

let mockServer: Server;
let mockPort: number;

function parseBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks).toString()));
  });
}

beforeAll(async () => {
  mockServer = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const url = req.url ?? '';
    const method = req.method ?? 'GET';

    // Health
    if (url === '/health' && method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ status: 'ok', model_loaded: true, gpu_available: true, backend_type: 'mlx' }));
      return;
    }

    // Generate (TTS)
    if (url === '/generate' && method === 'POST') {
      const body = JSON.parse(await parseBody(req));
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        id: 'gen-123',
        profile_id: body.profile_id,
        text: body.text,
        language: body.language,
        audio_path: '/data/gen-123.wav',
        duration: 2.5,
        seed: body.seed ?? 42,
        instruct: body.instruct ?? null,
        created_at: new Date().toISOString(),
      }));
      return;
    }

    // Transcribe (STT)
    if (url === '/transcribe' && method === 'POST') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ text: 'hello world', duration: 1.5 }));
      return;
    }

    // Profiles list
    if (url === '/profiles' && method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify([
        { id: 'p1', name: 'Default', description: null, language: 'en', created_at: new Date().toISOString(), updated_at: new Date().toISOString() },
      ]));
      return;
    }

    // Profiles create
    if (url === '/profiles' && method === 'POST') {
      const body = JSON.parse(await parseBody(req));
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        id: 'p-new',
        name: body.name,
        description: body.description ?? null,
        language: body.language ?? 'en',
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      }));
      return;
    }

    // Models status
    if (url === '/models/status' && method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ models: [{ model_name: '1.7B', display_name: 'Qwen3-TTS 1.7B', downloaded: true, loaded: true }] }));
      return;
    }

    // Audio export (binary)
    if (url.match(/^\/history\/.*\/export-audio$/) && method === 'GET') {
      const fakeWav = Buffer.from('RIFF....WAVEfmt ', 'ascii');
      res.writeHead(200, { 'Content-Type': 'audio/wav' });
      res.end(fakeWav);
      return;
    }

    res.writeHead(404);
    res.end('not found');
  });

  await new Promise<void>((resolve) => {
    mockServer.listen(0, () => {
      mockPort = (mockServer.address() as { port: number }).port;
      resolve();
    });
  });
});

afterAll(() => {
  mockServer.close();
});

// ── Tests ─────────────────────────────────────────────────────────────────────

function makeConfig(): MeshServiceConfig {
  return {
    id: 'voicebox',
    baseUrl: `http://localhost:${mockPort}`,
    taskTypes: ['tts', 'tts-with-audio', 'stt', 'voice-profiles', 'voice-samples', 'voice-models', 'voice-health'],
  };
}

describe('VoiceboxHandler', () => {
  test('health check', async () => {
    const handler = createVoiceboxHandler(makeConfig());
    const { result, durationMs } = await handler.handle('voice-health', {});
    expect(result).toEqual(expect.objectContaining({ status: 'ok', model_loaded: true, backend_type: 'mlx' }));
    expect(durationMs).toBeGreaterThanOrEqual(0);
  });

  test('TTS generation', async () => {
    const handler = createVoiceboxHandler(makeConfig());
    const { result } = await handler.handle('tts', {
      profileId: 'p1',
      text: 'Hello from the mesh!',
      language: 'en',
    });
    const gen = result as Record<string, unknown>;
    expect(gen.id).toBe('gen-123');
    expect(gen.text).toBe('Hello from the mesh!');
    expect(gen.profile_id).toBe('p1');
    expect(gen.duration).toBe(2.5);
  });

  test('TTS with audio download', async () => {
    const handler = createVoiceboxHandler(makeConfig());
    const { result } = await handler.handle('tts-with-audio', {
      profileId: 'p1',
      text: 'Hello with audio',
    });
    const r = result as { generation: Record<string, unknown>; audio: Record<string, unknown> };
    expect(r.generation.id).toBe('gen-123');
    expect(r.audio).toEqual(expect.objectContaining({ _binary: true, contentType: 'audio/wav' }));
  });

  test('STT transcription', async () => {
    const handler = createVoiceboxHandler(makeConfig());
    // Fake base64 audio
    const fakeAudio = Buffer.from('fake audio data').toString('base64');
    const { result } = await handler.handle('stt', {
      audio: fakeAudio,
      filename: 'test.ogg',
    });
    const r = result as { text: string; duration: number };
    expect(r.text).toBe('hello world');
    expect(r.duration).toBe(1.5);
  });

  test('STT without audio throws', async () => {
    const handler = createVoiceboxHandler(makeConfig());
    await expect(handler.handle('stt', {})).rejects.toThrow('audio');
  });

  test('list voice profiles', async () => {
    const handler = createVoiceboxHandler(makeConfig());
    const { result } = await handler.handle('voice-profiles', { action: 'list' });
    const profiles = result as Array<Record<string, unknown>>;
    expect(profiles).toHaveLength(1);
    expect(profiles[0].name).toBe('Default');
  });

  test('create voice profile', async () => {
    const handler = createVoiceboxHandler(makeConfig());
    const { result } = await handler.handle('voice-profiles', {
      action: 'create',
      name: 'Example',
      description: 'My voice',
    });
    const profile = result as Record<string, unknown>;
    expect(profile.id).toBe('p-new');
    expect(profile.name).toBe('Example');
  });

  test('model status', async () => {
    const handler = createVoiceboxHandler(makeConfig());
    const { result } = await handler.handle('voice-models', { action: 'status' });
    const r = result as { models: Array<Record<string, unknown>> };
    expect(r.models[0].model_name).toBe('1.7B');
    expect(r.models[0].loaded).toBe(true);
  });

  test('unsupported task type throws', async () => {
    const handler = createVoiceboxHandler(makeConfig());
    await expect(handler.handle('unknown-task', {})).rejects.toThrow('unsupported task type');
  });

  test('unknown voice-profiles action throws', async () => {
    const handler = createVoiceboxHandler(makeConfig());
    await expect(handler.handle('voice-profiles', { action: 'explode' })).rejects.toThrow('unknown action');
  });
});

describe('createServiceHandlers', () => {
  test('creates voicebox handler from config', () => {
    const handlers = createServiceHandlers([makeConfig()]);
    expect(handlers).toHaveLength(1);
    expect(handlers[0].id).toBe('voicebox');
    expect(handlers[0].taskTypes).toContain('tts');
  });

  test('skips unknown service types', () => {
    const handlers = createServiceHandlers([
      { id: 'unknown-service', baseUrl: 'http://localhost:9999', taskTypes: ['foo'] },
    ]);
    expect(handlers).toHaveLength(0);
  });

  test('handles multiple services', () => {
    const handlers = createServiceHandlers([
      makeConfig(),
      { id: 'unknown-service', baseUrl: 'http://localhost:9999', taskTypes: ['foo'] },
    ]);
    expect(handlers).toHaveLength(1);
  });
});
