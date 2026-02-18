/**
 * src/memory/embeddings.ts
 *
 * Local embedding provider using @huggingface/transformers (transformers.js).
 *
 * Model: Xenova/all-MiniLM-L6-v2
 *   - 384-dimensional output
 *   - ~23MB download, cached at ~/.cache/huggingface/ after first use
 *   - Runs fully on CPU — no GPU required, no API calls
 *
 * Design:
 * - Lazy initialization: the model is NOT loaded at construction time.
 *   It loads on the first call to embed() or embedBatch().
 *   This keeps boot time fast even if memory search is never used.
 * - The pipeline is cached after first load (singleton within the instance).
 * - Dynamic import is required because @huggingface/transformers is ESM-only
 *   and the dynamic import avoids blocking the Node module resolution at boot.
 */

// ─── EmbeddingProvider ────────────────────────────────────────────────────────

const MODEL_ID = 'Xenova/all-MiniLM-L6-v2';

/** Minimal interface matching the FeatureExtractionPipeline from transformers.js */
interface FeatureExtractionPipeline {
  (
    text: string | string[],
    options: { pooling: string; normalize: boolean },
  ): Promise<{ tolist(): number[][] }>;
}

export class EmbeddingProvider {
  /** Cached pipeline instance — null until first use */
  private pipelineInstance: FeatureExtractionPipeline | null = null;

  /**
   * Lazily load and return the embedding pipeline.
   * Subsequent calls return the cached instance immediately.
   */
  private async getPipeline(): Promise<FeatureExtractionPipeline> {
    if (this.pipelineInstance !== null) {
      return this.pipelineInstance;
    }

    // Dynamic import keeps boot-time module resolution clean
    const { pipeline } = await import('@huggingface/transformers');
    this.pipelineInstance = (await pipeline('feature-extraction', MODEL_ID)) as unknown as FeatureExtractionPipeline;
    return this.pipelineInstance;
  }

  /**
   * Embed a single text string.
   * Returns a 384-dimensional float array.
   */
  async embed(text: string): Promise<number[]> {
    const pipe = await this.getPipeline();
    const output = await pipe(text, { pooling: 'mean', normalize: true });
    return output.tolist()[0]!;
  }

  /**
   * Batch embed multiple texts for indexing efficiency.
   * Returns one embedding per input text, in the same order.
   */
  async embedBatch(texts: string[]): Promise<number[][]> {
    if (texts.length === 0) return [];
    const pipe = await this.getPipeline();
    const output = await pipe(texts, { pooling: 'mean', normalize: true });
    return output.tolist();
  }
}
