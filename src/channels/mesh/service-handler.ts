/**
 * src/channels/mesh/service-handler.ts
 *
 * Routes mesh task requests to local HTTP services (e.g. Voicebox).
 * Each service declares which taskTypes it handles. The handler maps
 * task params to HTTP API calls and returns results.
 */

import type { MeshServiceConfig } from './types.js';

/**
 * Result from a service handler call.
 */
export interface ServiceResult {
  result: unknown;
  durationMs: number;
}

/**
 * A registered service handler that can process mesh task requests.
 */
export interface ServiceHandler {
  /** Service ID */
  id: string;
  /** Task types this handler supports */
  taskTypes: string[];
  /** Handle a task request */
  handle(taskType: string, params: Record<string, unknown>): Promise<ServiceResult>;
}

/**
 * Create a Voicebox service handler that proxies TTS/STT/profile
 * requests to a local Voicebox API instance.
 */
export function createVoiceboxHandler(config: MeshServiceConfig): ServiceHandler {
  const { baseUrl } = config;

  async function apiCall(
    method: string,
    path: string,
    body?: unknown,
    formData?: FormData,
  ): Promise<unknown> {
    const url = `${baseUrl}${path}`;
    const opts: RequestInit = { method };

    if (formData) {
      opts.body = formData;
    } else if (body !== undefined) {
      opts.headers = { 'Content-Type': 'application/json' };
      opts.body = JSON.stringify(body);
    }

    const res = await fetch(url, opts);
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      throw new Error(`Voicebox API ${method} ${path} returned ${res.status}: ${text}`);
    }

    const contentType = res.headers.get('content-type') ?? '';

    // Binary response (audio files)
    if (contentType.startsWith('audio/') || contentType === 'application/octet-stream') {
      const buf = await res.arrayBuffer();
      return {
        _binary: true,
        contentType,
        data: Buffer.from(buf).toString('base64'),
        sizeBytes: buf.byteLength,
      };
    }

    // ZIP response (exports)
    if (contentType === 'application/zip' || contentType === 'application/x-zip-compressed') {
      const buf = await res.arrayBuffer();
      return {
        _binary: true,
        contentType: 'application/zip',
        data: Buffer.from(buf).toString('base64'),
        sizeBytes: buf.byteLength,
      };
    }

    return res.json();
  }

  return {
    id: config.id,
    taskTypes: config.taskTypes,

    async handle(taskType: string, params: Record<string, unknown>): Promise<ServiceResult> {
      const startTime = Date.now();

      switch (taskType) {
        // ── TTS: Text-to-Speech ─────────────────────────────────────────
        case 'tts': {
          const result = await apiCall('POST', '/generate', {
            profile_id: params.profileId ?? params.profile_id,
            text: params.text,
            language: params.language ?? 'en',
            seed: params.seed,
            model_size: params.modelSize ?? params.model_size ?? '1.7B',
            instruct: params.instruct,
          });
          return { result, durationMs: Date.now() - startTime };
        }

        // ── TTS with audio download ─────────────────────────────────────
        case 'tts-with-audio': {
          // Generate, then fetch the audio file
          const gen = (await apiCall('POST', '/generate', {
            profile_id: params.profileId ?? params.profile_id,
            text: params.text,
            language: params.language ?? 'en',
            seed: params.seed,
            model_size: params.modelSize ?? params.model_size ?? '1.7B',
            instruct: params.instruct,
          })) as { id: string; duration: number; [k: string]: unknown };

          const audio = await apiCall('GET', `/history/${gen.id}/export-audio`);
          return {
            result: { generation: gen, audio },
            durationMs: Date.now() - startTime,
          };
        }

        // ── STT: Speech-to-Text ─────────────────────────────────────────
        case 'stt': {
          // params.audio should be base64-encoded audio
          // params.filename for the filename hint
          // params.language optional
          const audioData = params.audio as string;
          const filename = (params.filename as string) ?? 'audio.ogg';
          const language = params.language as string | undefined;

          if (!audioData) {
            throw new Error('stt task requires "audio" param (base64-encoded audio data)');
          }

          const audioBuffer = Buffer.from(audioData, 'base64');
          const blob = new Blob([audioBuffer]);

          const form = new FormData();
          form.append('file', blob, filename);
          if (language) form.append('language', language);

          const result = await apiCall('POST', '/transcribe', undefined, form);
          return { result, durationMs: Date.now() - startTime };
        }

        // ── Voice Profiles ──────────────────────────────────────────────
        case 'voice-profiles': {
          const action = params.action as string;
          switch (action) {
            case 'list':
              return { result: await apiCall('GET', '/profiles'), durationMs: Date.now() - startTime };

            case 'get':
              return { result: await apiCall('GET', `/profiles/${params.profileId}`), durationMs: Date.now() - startTime };

            case 'create':
              return {
                result: await apiCall('POST', '/profiles', {
                  name: params.name,
                  description: params.description,
                  language: params.language ?? 'en',
                }),
                durationMs: Date.now() - startTime,
              };

            case 'delete':
              return { result: await apiCall('DELETE', `/profiles/${params.profileId}`), durationMs: Date.now() - startTime };

            default:
              throw new Error(`voice-profiles: unknown action "${action}"`);
          }
        }

        // ── Voice Profile Samples ───────────────────────────────────────
        case 'voice-samples': {
          const action = params.action as string;
          switch (action) {
            case 'list':
              return { result: await apiCall('GET', `/profiles/${params.profileId}/samples`), durationMs: Date.now() - startTime };

            case 'add': {
              const sampleData = params.audio as string;
              const sampleFilename = (params.filename as string) ?? 'sample.wav';
              const referenceText = params.referenceText as string;

              if (!sampleData || !referenceText) {
                throw new Error('voice-samples add requires "audio" (base64) and "referenceText"');
              }

              const buf = Buffer.from(sampleData, 'base64');
              const blob = new Blob([buf]);
              const form = new FormData();
              form.append('file', blob, sampleFilename);
              form.append('reference_text', referenceText);

              return { result: await apiCall('POST', `/profiles/${params.profileId}/samples`, undefined, form), durationMs: Date.now() - startTime };
            }

            case 'delete':
              return { result: await apiCall('DELETE', `/profiles/samples/${params.sampleId}`), durationMs: Date.now() - startTime };

            default:
              throw new Error(`voice-samples: unknown action "${action}"`);
          }
        }

        // ── Model Management ────────────────────────────────────────────
        case 'voice-models': {
          const action = params.action as string;
          switch (action) {
            case 'status':
              return { result: await apiCall('GET', '/models/status'), durationMs: Date.now() - startTime };
            case 'load':
              return { result: await apiCall('POST', '/models/load' + (params.modelSize ? `?model_size=${params.modelSize}` : '')), durationMs: Date.now() - startTime };
            case 'unload':
              return { result: await apiCall('POST', '/models/unload'), durationMs: Date.now() - startTime };
            default:
              throw new Error(`voice-models: unknown action "${action}"`);
          }
        }

        // ── Health Check ────────────────────────────────────────────────
        case 'voice-health': {
          const result = await apiCall('GET', '/health');
          return { result, durationMs: Date.now() - startTime };
        }

        default:
          throw new Error(`voicebox handler: unsupported task type "${taskType}"`);
      }
    },
  };
}

/**
 * Create service handlers from spoke config.
 * Maps known service IDs to their handler factories.
 */
export function createServiceHandlers(services: MeshServiceConfig[]): ServiceHandler[] {
  const handlers: ServiceHandler[] = [];

  for (const svc of services) {
    switch (svc.id) {
      case 'voicebox':
        handlers.push(createVoiceboxHandler(svc));
        break;
      default:
        console.warn(`[service-handler] unknown service type: ${svc.id} — skipping`);
    }
  }

  return handlers;
}
