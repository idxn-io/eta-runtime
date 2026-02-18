/**
 * src/providers/model-router.ts
 *
 * ModelRouter — resolves model aliases, selects providers, manages fallback
 * chains, and records usage for cost tracking.
 *
 * Design:
 * - Providers register themselves by ID
 * - Aliases map human-readable names ('opus') to { providerId, modelId }
 * - resolveModel checks aliases first; for bare model IDs it infers provider
 *   by known prefix conventions ('claude-' → anthropic, else openai-compat)
 * - Fallback chains: if the primary fails, try alternatives in order
 * - Usage entries are logged in-memory (sessions/observability can drain them)
 *
 * No singletons — instantiate per application or per test.
 */

import type {
  LLMProvider,
  InferenceRequest,
  InferenceResult,
  InferenceChunk,
  UsageEntry,
} from './types.js';

interface ResolvedModel {
  provider: LLMProvider;
  modelId: string;
}

interface AliasEntry {
  providerId: string;
  modelId: string;
}

export class ModelRouter {
  private providers = new Map<string, LLMProvider>();
  private aliases = new Map<string, AliasEntry>();
  /** Maps a primary alias/modelId to an ordered list of fallback alias/modelIds */
  private fallbackChains = new Map<string, string[]>();
  private usageLog: UsageEntry[] = [];

  // ─── Registration ─────────────────────────────────────────────────────────

  /**
   * Register a provider. The first registered provider becomes the implicit
   * fallback for model IDs that don't match any known prefix.
   */
  registerProvider(provider: LLMProvider): void {
    this.providers.set(provider.id, provider);
  }

  /**
   * Register an alias for a model.
   *
   * @param alias        Short name, e.g. 'opus'
   * @param modelId      Fully-qualified model ID, e.g. 'claude-opus-4-5'
   * @param providerId   Which provider owns this model. Optional — inferred
   *                     from the modelId if omitted (claude-* → anthropic).
   */
  registerAlias(alias: string, modelId: string, providerId?: string): void {
    const resolvedProviderId = providerId ?? this.inferProviderId(modelId);
    this.aliases.set(alias, { providerId: resolvedProviderId, modelId });
  }

  /**
   * Define a fallback chain. If `primary` fails, the router will retry
   * each fallback in order.
   *
   * @param primary    The primary alias or model ID
   * @param fallbacks  Ordered list of fallback aliases or model IDs
   */
  setFallbacks(primary: string, fallbacks: string[]): void {
    this.fallbackChains.set(primary, fallbacks);
  }

  // ─── Resolution ───────────────────────────────────────────────────────────

  /**
   * Resolve an alias or model ID to a concrete { provider, modelId } pair.
   * Throws if the provider referenced isn't registered.
   */
  resolveModel(aliasOrId: string): ResolvedModel {
    // Check aliases first
    const aliasEntry = this.aliases.get(aliasOrId);
    if (aliasEntry) {
      const provider = this.providers.get(aliasEntry.providerId);
      if (!provider) {
        throw new Error(
          `ModelRouter: provider '${aliasEntry.providerId}' not registered (needed for alias '${aliasOrId}')`,
        );
      }
      return { provider, modelId: aliasEntry.modelId };
    }

    // Not an alias — treat as a direct model ID and infer provider
    const providerId = this.inferProviderId(aliasOrId);
    const provider =
      this.providers.get(providerId) ??
      // Fall back to first registered provider if prefix didn't match anything registered
      [...this.providers.values()][0];

    if (!provider) {
      throw new Error('ModelRouter: no providers registered');
    }

    return { provider, modelId: aliasOrId };
  }

  // ─── Routing ──────────────────────────────────────────────────────────────

  /**
   * Route a non-streaming inference request.
   * Tries fallback chain on failure.
   */
  async route(request: InferenceRequest): Promise<InferenceResult> {
    const { provider, modelId } = this.resolveModel(request.model);
    const resolvedRequest = { ...request, model: modelId };

    try {
      const result = await provider.sendMessage(resolvedRequest);
      this.recordUsage(provider.id, result);
      return result;
    } catch (primaryError) {
      // Attempt fallbacks if configured
      const fallbacks = this.fallbackChains.get(request.model) ?? [];
      for (const fallbackAlias of fallbacks) {
        try {
          const fallbackResolved = this.resolveModel(fallbackAlias);
          const fallbackRequest = { ...request, model: fallbackResolved.modelId };
          const result = await fallbackResolved.provider.sendMessage(fallbackRequest);
          this.recordUsage(fallbackResolved.provider.id, result);
          return result;
        } catch {
          // Try next fallback
          continue;
        }
      }
      // All fallbacks exhausted — rethrow the primary error
      throw primaryError;
    }
  }

  /**
   * Route a streaming inference request.
   * Yields InferenceChunk items from the resolved provider.
   * Falls back to non-streaming alternatives on connection failure.
   */
  async *routeStream(request: InferenceRequest): AsyncIterable<InferenceChunk> {
    const { provider, modelId } = this.resolveModel(request.model);
    const resolvedRequest = { ...request, model: modelId };

    try {
      yield* provider.streamMessage(resolvedRequest);
    } catch (primaryError) {
      // Attempt fallbacks
      const fallbacks = this.fallbackChains.get(request.model) ?? [];
      for (const fallbackAlias of fallbacks) {
        try {
          const fallbackResolved = this.resolveModel(fallbackAlias);
          const fallbackRequest = { ...request, model: fallbackResolved.modelId };
          yield* fallbackResolved.provider.streamMessage(fallbackRequest);
          return;
        } catch {
          continue;
        }
      }
      throw primaryError;
    }
  }

  // ─── Cost Tracking ────────────────────────────────────────────────────────

  /**
   * Drain all recorded usage entries. Returns a copy and clears the log.
   * Useful for periodic flush to a metrics system.
   */
  drainUsageLog(): UsageEntry[] {
    const entries = [...this.usageLog];
    this.usageLog = [];
    return entries;
  }

  /** Read usage log without clearing it */
  peekUsageLog(): readonly UsageEntry[] {
    return this.usageLog;
  }

  /**
   * Record estimated usage for a completed streaming request.
   *
   * Streaming responses don't return an InferenceResult with token counts, so
   * we estimate outputTokens from the accumulated content length (~4 chars/token).
   * inputTokens is logged as 0 (unknown) until M2+ session layer can supply real
   * counts from provider response headers or trailer metadata.
   *
   * @param providerId             The provider that handled the stream
   * @param model                  The resolved model ID (not the alias)
   * @param estimatedOutputTokens  Math.ceil(fullContent.length / 4)
   */
  recordStreamUsage(providerId: string, model: string, estimatedOutputTokens: number): void {
    const entry: UsageEntry = {
      timestamp: Date.now(),
      model,
      provider: providerId,
      // inputTokens is unavailable from streaming — placeholder until real header data (M2+)
      inputTokens: 0,
      outputTokens: estimatedOutputTokens,
    };
    this.usageLog.push(entry);
    console.log(
      `[ModelRouter] stream usage provider=${providerId} model=${model} ` +
        `in=0(est) out=${estimatedOutputTokens}(est)`,
    );
  }

  // ─── Internals ─────────────────────────────────────────────────────────────

  /**
   * Infer a provider ID from a model ID using known naming conventions.
   * This is a best-effort heuristic; explicit alias registration is preferred.
   *
   * Conventions:
   *   'claude-*'   → 'anthropic'
   *   'gpt-*'      → 'openai-compat'
   *   'o1-*'       → 'openai-compat'
   *   everything else → 'openai-compat' (most compatible providers use OpenAI format)
   */
  private inferProviderId(modelId: string): string {
    if (modelId.startsWith('claude-')) return 'anthropic';
    return 'openai-compat';
  }

  private recordUsage(providerId: string, result: InferenceResult): void {
    const entry: UsageEntry = {
      timestamp: Date.now(),
      model: result.model,
      provider: providerId,
      inputTokens: result.usage.inputTokens,
      outputTokens: result.usage.outputTokens,
    };
    this.usageLog.push(entry);
    // Log for observability — routable to a metrics system later
    console.log(
      `[ModelRouter] usage provider=${providerId} model=${result.model} ` +
        `in=${result.usage.inputTokens} out=${result.usage.outputTokens}`,
    );
  }
}
