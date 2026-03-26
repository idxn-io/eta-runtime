/**
 * src/providers/index.ts
 *
 * Public API barrel export for Eta's providers module.
 */

// ─── Types ────────────────────────────────────────────────────────────────────
export type {
  LLMProvider,
  InferenceRequest,
  InferenceResult,
  InferenceChunk,
  Message,
  ToolResult,
  UsageEntry,
  // Re-exported from core for consumers who only import from providers
  ToolCall,
  ToolDefinition,
} from './types.js';

// ─── Provider Adapters ────────────────────────────────────────────────────────
export { AnthropicProvider } from './anthropic.js';
export { OpenAICompatProvider } from './openai-compat.js';
export type { OpenAICompatConfig } from './openai-compat.js';

// ─── Errors ───────────────────────────────────────────────────────────────────
export { ContextOverflowError } from './errors.js';

// ─── Router ───────────────────────────────────────────────────────────────────
export { ModelRouter } from './model-router.js';
export type { FallbackInfo } from './model-router.js';

// ─── Event Bus Integration ────────────────────────────────────────────────────
export { ModelRouterSystem } from './model-router-system.js';
