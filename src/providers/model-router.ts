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
  maxTokens?: number;
  /** Thinking API mode from alias config — 'adaptive' | 'extended' | undefined */
  thinkingMode?: 'adaptive' | 'extended';
}

interface AliasEntry {
  providerId: string;
  modelId: string;
  maxTokens?: number;
  thinkingMode?: 'adaptive' | 'extended';
}

/**
 * Errors thrown client-side by the provider SDK before any request is sent
 * (e.g. Anthropic SDK "Streaming is required for operations that may take
 * longer than 10 minutes"). They describe a bad request shape, not model or
 * provider unavailability, so downgrading to a fallback model hides the bug
 * and silently degrades the session. Rethrow instead of falling back.
 */
export function isClientSideRequestError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return msg.includes('Streaming is required for operations that may take longer than 10 minutes');
}

/** Fallback event info — exposed for system prompt injection */
export interface FallbackInfo {
  requested: string;
  actual: string;
  reason: string;
  timestamp: number;
}

export class ModelRouter {
  private providers = new Map<string, LLMProvider>();
  private aliases = new Map<string, AliasEntry>();
  /** Maps a primary alias/modelId to an ordered list of fallback alias/modelIds */
  private fallbackChains = new Map<string, string[]>();
  private usageLog: UsageEntry[] = [];
  
  /** Track last fallback event for system prompt surfacing */
  private lastFallback: FallbackInfo | null = null;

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
  registerAlias(alias: string, modelId: string, providerId?: string, maxTokens?: number, thinkingMode?: 'adaptive' | 'extended'): void {
    const resolvedProviderId = providerId ?? this.inferProviderId(modelId);
    this.aliases.set(alias, { providerId: resolvedProviderId, modelId, maxTokens, thinkingMode });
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

  /**
   * Get the last fallback event, if any.
   * Used by ContextBuilder to surface fallback state in the system prompt.
   */
  getLastFallback(): FallbackInfo | null {
    return this.lastFallback;
  }

  /**
   * Clear the fallback state.
   * Called when primary model succeeds to reset the warning.
   */
  clearFallback(): void {
    this.lastFallback = null;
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
      return { provider, modelId: aliasEntry.modelId, maxTokens: aliasEntry.maxTokens, thinkingMode: aliasEntry.thinkingMode };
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
    const { provider, modelId, maxTokens, thinkingMode } = this.resolveModel(request.model);
    const resolvedRequest = {
      ...request,
      model: modelId,
      // Per-alias maxTokens as default; request-level overrides
      ...(maxTokens && !request.maxTokens ? { maxTokens } : {}),
      // Inject alias-level thinkingMode into thinking config if present
      ...(thinkingMode && request.thinking ? {
        thinking: { ...request.thinking, mode: request.thinking.mode ?? thinkingMode },
      } : {}),
    };

    try {
      const result = await provider.sendMessage(resolvedRequest);
      this.recordUsage(provider.id, result);
      // Primary succeeded — clear any previous fallback state
      this.lastFallback = null;
      return result;
    } catch (primaryError) {
      if (isClientSideRequestError(primaryError)) throw primaryError;
      // Attempt fallbacks if configured
      const fallbacks = this.fallbackChains.get(request.model) ?? [];
      for (const fallbackAlias of fallbacks) {
        try {
          const fallbackResolved = this.resolveModel(fallbackAlias);
          const fallbackRequest = {
            ...request,
            model: fallbackResolved.modelId,
            ...(fallbackResolved.maxTokens && !request.maxTokens ? { maxTokens: fallbackResolved.maxTokens } : {}),
          };
          const result = await fallbackResolved.provider.sendMessage(fallbackRequest);
          this.recordUsage(fallbackResolved.provider.id, result);
          
          // Record fallback event for system prompt surfacing
          const reason = primaryError instanceof Error ? primaryError.message : 'unknown error';
          this.lastFallback = {
            requested: request.model,
            actual: fallbackAlias,
            reason,
            timestamp: Date.now(),
          };
          console.log(
            `[ModelRouter] ⚠️ FALLBACK: requested=${request.model} actual=${fallbackAlias} reason=${reason}`,
          );
          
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
    const { provider, modelId, maxTokens, thinkingMode } = this.resolveModel(request.model);
    const resolvedRequest = {
      ...request,
      model: modelId,
      ...(maxTokens && !request.maxTokens ? { maxTokens } : {}),
      // Inject alias-level thinkingMode into thinking config if present
      ...(thinkingMode && request.thinking ? {
        thinking: { ...request.thinking, mode: request.thinking.mode ?? thinkingMode },
      } : {}),
    };

    try {
      yield* provider.streamMessage(resolvedRequest);
      // Primary succeeded — clear any previous fallback state
      this.lastFallback = null;
    } catch (primaryError) {
      if (isClientSideRequestError(primaryError)) throw primaryError;
      // Attempt fallbacks
      const fallbacks = this.fallbackChains.get(request.model) ?? [];
      for (const fallbackAlias of fallbacks) {
        try {
          const fallbackResolved = this.resolveModel(fallbackAlias);
          const fallbackRequest = {
            ...request,
            model: fallbackResolved.modelId,
            ...(fallbackResolved.maxTokens && !request.maxTokens ? { maxTokens: fallbackResolved.maxTokens } : {}),
          };
          yield* fallbackResolved.provider.streamMessage(fallbackRequest);
          
          // Record fallback event for system prompt surfacing
          const reason = primaryError instanceof Error ? primaryError.message : 'unknown error';
          this.lastFallback = {
            requested: request.model,
            actual: fallbackAlias,
            reason,
            timestamp: Date.now(),
          };
          console.log(
            `[ModelRouter] ⚠️ FALLBACK: requested=${request.model} actual=${fallbackAlias} reason=${reason}`,
          );
          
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
   * Record usage for a completed streaming request.
   *
   * If the provider's final chunk includes real usage data (Anthropic does),
   * we use that. Otherwise falls back to estimated output tokens.
   */
  recordStreamUsage(
    providerId: string,
    model: string,
    estimatedOutputTokens: number,
    realUsage?: {
      inputTokens: number;
      outputTokens: number;
      cacheReadTokens?: number;
      cacheCreationTokens?: number;
    },
  ): void {
    const entry: UsageEntry = {
      timestamp: Date.now(),
      model,
      provider: providerId,
      inputTokens: realUsage?.inputTokens ?? 0,
      outputTokens: realUsage?.outputTokens ?? estimatedOutputTokens,
      cacheReadTokens: realUsage?.cacheReadTokens,
      cacheCreationTokens: realUsage?.cacheCreationTokens,
    };
    this.usageLog.push(entry);

    if (realUsage) {
      const cacheRead = realUsage.cacheReadTokens ?? 0;
      const cacheWrite = realUsage.cacheCreationTokens ?? 0;
      const totalInput = realUsage.inputTokens + cacheRead + cacheWrite;
      const cacheInfo = cacheRead > 0 || cacheWrite > 0
        ? ` cache_read=${cacheRead} cache_write=${cacheWrite}` +
          (totalInput > 0 ? ` hit=${Math.round((cacheRead / totalInput) * 100)}%` : '')
        : '';
      console.log(
        `[ModelRouter] usage provider=${providerId} model=${model} ` +
          `in=${realUsage.inputTokens} out=${realUsage.outputTokens}${cacheInfo}`,
      );
    } else {
      console.log(
        `[ModelRouter] stream usage provider=${providerId} model=${model} ` +
          `in=0(est) out=${estimatedOutputTokens}(est)`,
      );
    }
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
      cacheReadTokens: result.usage.cacheReadTokens,
      cacheCreationTokens: result.usage.cacheCreationTokens,
    };
    this.usageLog.push(entry);

    // Log for observability — include cache stats when present
    const cacheRead = result.usage.cacheReadTokens ?? 0;
    const cacheWrite = result.usage.cacheCreationTokens ?? 0;
    const totalInput = result.usage.inputTokens + cacheRead + cacheWrite;
    const cacheInfo = cacheRead > 0 || cacheWrite > 0
      ? ` cache_read=${cacheRead} cache_write=${cacheWrite}` +
        (totalInput > 0 ? ` hit=${Math.round((cacheRead / totalInput) * 100)}%` : '')
      : '';

    console.log(
      `[ModelRouter] usage provider=${providerId} model=${result.model} ` +
        `in=${result.usage.inputTokens} out=${result.usage.outputTokens}${cacheInfo}`,
    );
  }
}
