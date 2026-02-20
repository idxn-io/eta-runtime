/**
 * src/memory/embedding-worker.ts
 *
 * Worker thread for text embedding. Runs @huggingface/transformers ONNX
 * inference off the main thread so the event loop stays responsive.
 *
 * Protocol:
 *   parentPort messages IN  → { type: 'embed', id, texts: string[] }
 *   parentPort messages OUT → { type: 'result', id, embeddings: number[][] }
 *                           | { type: 'error', id, error: string }
 *                           | { type: 'ready' }
 *
 * The worker lazily loads the model on first request and keeps it warm
 * for subsequent calls. Sending 'embed' with a single text works fine —
 * batch and single are the same code path.
 */

import { parentPort } from 'node:worker_threads';

const MODEL_ID = 'Xenova/all-MiniLM-L6-v2';

interface FeatureExtractionPipeline {
  (
    text: string | string[],
    options: { pooling: string; normalize: boolean },
  ): Promise<{ tolist(): number[][] }>;
}

let pipeline: FeatureExtractionPipeline | null = null;

async function getPipeline(): Promise<FeatureExtractionPipeline> {
  if (pipeline !== null) return pipeline;
  const { pipeline: createPipeline } = await import('@huggingface/transformers');
  pipeline = (await createPipeline('feature-extraction', MODEL_ID)) as unknown as FeatureExtractionPipeline;
  return pipeline;
}

interface EmbedRequest {
  type: 'embed';
  id: string;
  texts: string[];
}

parentPort!.on('message', async (msg: EmbedRequest) => {
  if (msg.type !== 'embed') return;

  try {
    const pipe = await getPipeline();
    const output = await pipe(msg.texts, { pooling: 'mean', normalize: true });
    parentPort!.postMessage({
      type: 'result',
      id: msg.id,
      embeddings: output.tolist(),
    });
  } catch (err) {
    parentPort!.postMessage({
      type: 'error',
      id: msg.id,
      error: String(err),
    });
  }
});

// Signal that the worker is alive (model loads lazily on first embed)
parentPort!.postMessage({ type: 'ready' });
