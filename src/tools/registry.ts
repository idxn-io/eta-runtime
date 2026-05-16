/**
 * src/tools/registry.ts
 *
 * ToolRegistry — central catalogue of all available tools.
 *
 * Responsibilities:
 * - Store tool definitions (name, description, parameters schema, handler)
 * - Provide schema-only views for passing to the model (no handler leakage)
 * - Execute tool calls: validate params, invoke handler, catch exceptions
 *
 * Design:
 * - No singletons — instantiate per agent or per test
 * - execute() NEVER throws — all exceptions become ToolResult { status: 'error' }
 * - Param validation is fail-fast on required fields; no deep type coercion
 * - Uses core ToolCall (with `arguments` field) as the execution contract
 */

import type { ToolCall } from '../core/index.js';
import type { ToolDefinition, ToolResult, ToolContext } from './types.js';

export class ToolRegistry {
  private readonly tools = new Map<string, ToolDefinition>();

  // ─── Registration ──────────────────────────────────────────────────────────

  /**
   * Register a tool. Subsequent registrations with the same name overwrite
   * the previous entry (allows runtime tool replacement in tests).
   */
  register(tool: ToolDefinition): void {
    this.tools.set(tool.name, tool);
  }

  /**
   * Remove a tool by name. No-op if the tool doesn't exist.
   * Returns true if a tool was actually removed.
   */
  unregister(name: string): boolean {
    return this.tools.delete(name);
  }

  // ─── Lookup ───────────────────────────────────────────────────────────────

  get(name: string): ToolDefinition | undefined {
    return this.tools.get(name);
  }

  list(): ToolDefinition[] {
    return [...this.tools.values()];
  }

  /**
   * Return schema-only views suitable for passing to a model as tool definitions.
   * Strips the handler — models receive JSON descriptions, not executable code.
   */
  getSchemas(): Array<{ name: string; description: string; parameters: Record<string, unknown> }> {
    return this.list().map(({ name, description, parameters }) => ({
      name,
      description,
      parameters,
    }));
  }

  // ─── Execution ────────────────────────────────────────────────────────────

  /**
   * Execute a tool call. Steps:
   *   1. Look up the tool — error if not found
   *   2. Validate required params — error if missing
   *   3. Invoke handler — catch any exception and return as error
   *
   * Uses the core ToolCall type whose arguments are in `call.arguments`.
   */
  async execute(call: ToolCall, context: ToolContext): Promise<ToolResult> {
    const tool = this.tools.get(call.name);
    if (tool === undefined) {
      return {
        status: 'error',
        error: `Unknown tool: '${call.name}'`,
      };
    }

    // Validate required parameters against JSON Schema
    const validationError = this.validateParams(call.arguments, tool.parameters);
    if (validationError !== null) {
      return {
        status: 'error',
        error: `Parameter validation failed for '${call.name}': ${validationError}`,
      };
    }

    // Execute with full exception isolation
    try {
      return await tool.handler(call.arguments, context);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return {
        status: 'error',
        error: `Tool '${call.name}' threw unexpectedly: ${message}`,
      };
    }
  }

  // ─── Param Validation ─────────────────────────────────────────────────────

  /**
   * Validate that all required params are present.
   * Returns an error string on failure, null on success.
   *
   * This is intentionally minimal:
   * - Checks required[] from JSON Schema
   * - Does NOT do deep type coercion (single trusted user; LLMs generally obey schemas)
   */
  private validateParams(
    args: Record<string, unknown>,
    schema: Record<string, unknown>,
  ): string | null {
    const required = schema['required'];
    if (!Array.isArray(required)) return null;

    for (const field of required) {
      if (typeof field !== 'string') continue;
      if (!(field in args) || args[field] === undefined || args[field] === null) {
        return `missing required field '${field}'`;
      }
    }

    return null;
  }
}
