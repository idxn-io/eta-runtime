/**
 * src/tools/__tests__/registry.test.ts
 *
 * Tests for ToolRegistry: registration, lookup, schema export, execution,
 * param validation, and exception isolation.
 */

import { describe, it, expect, vi } from 'vitest';
import { ToolRegistry } from '../registry.js';
import { EventBus } from '../../core/index.js';
import type { ToolDefinition, ToolContext, ToolResult } from '../types.js';

// ─── Helpers ──────────────────────────────────────────────────────────────────

function makeContext(overrides?: Partial<ToolContext>): ToolContext {
  return {
    sessionKey: 'test-session',
    workspaceDir: '/tmp',
    bus: new EventBus(),
    ...overrides,
  };
}

function makeTool(name: string, handler?: ToolDefinition['handler']): ToolDefinition {
  return {
    name,
    description: `Test tool: ${name}`,
    parameters: {
      type: 'object',
      properties: {
        value: { type: 'string', description: 'A value' },
      },
      required: ['value'],
    },
    handler:
      handler ??
      (async (params) => ({
        status: 'success',
        data: { echo: params['value'] },
      })),
  };
}

// ─── Registration ─────────────────────────────────────────────────────────────

describe('ToolRegistry registration', () => {
  it('registers a tool and retrieves it by name', () => {
    const registry = new ToolRegistry();
    const tool = makeTool('greet');
    registry.register(tool);
    expect(registry.get('greet')).toBe(tool);
  });

  it('returns undefined for unknown tool', () => {
    const registry = new ToolRegistry();
    expect(registry.get('unknown')).toBeUndefined();
  });

  it('overwrites an existing tool with the same name', () => {
    const registry = new ToolRegistry();
    const first = makeTool('thing');
    const second = makeTool('thing');
    registry.register(first);
    registry.register(second);
    expect(registry.get('thing')).toBe(second);
  });

  it('lists all registered tools', () => {
    const registry = new ToolRegistry();
    registry.register(makeTool('a'));
    registry.register(makeTool('b'));
    registry.register(makeTool('c'));
    expect(registry.list().map((t) => t.name)).toEqual(['a', 'b', 'c']);
  });
});

// ─── Schema Export ────────────────────────────────────────────────────────────

describe('ToolRegistry.getSchemas', () => {
  it('returns name, description, parameters — no handler', () => {
    const registry = new ToolRegistry();
    registry.register(makeTool('echo'));
    const schemas = registry.getSchemas();
    expect(schemas).toHaveLength(1);
    const schema = schemas[0]!;
    expect(schema.name).toBe('echo');
    expect(schema.description).toContain('echo');
    expect(schema.parameters).toBeDefined();
    expect('handler' in schema).toBe(false);
  });

  it('returns empty array when no tools registered', () => {
    const registry = new ToolRegistry();
    expect(registry.getSchemas()).toEqual([]);
  });
});

// ─── Execution — success path ──────────────────────────────────────────────────

describe('ToolRegistry.execute — success', () => {
  it('executes a tool and returns its result', async () => {
    const registry = new ToolRegistry();
    registry.register(makeTool('echo'));
    const ctx = makeContext();

    const result = await registry.execute(
      { id: 'call-1', name: 'echo', arguments: { value: 'hello' } },
      ctx,
    );

    expect(result.status).toBe('success');
    expect(result.data).toEqual({ echo: 'hello' });
  });

  it('passes full arguments to the handler', async () => {
    const handler = vi.fn<ToolDefinition['handler']>(async (params) => ({
      status: 'success',
      data: params,
    }));
    const registry = new ToolRegistry();
    registry.register({
      name: 'spy',
      description: 'spy',
      parameters: {
        type: 'object',
        properties: { a: { type: 'string' }, b: { type: 'number' } },
        required: ['a'],
      },
      handler,
    });

    await registry.execute(
      { id: 'x', name: 'spy', arguments: { a: 'foo', b: 42 } },
      makeContext(),
    );

    expect(handler).toHaveBeenCalledWith({ a: 'foo', b: 42 }, expect.any(Object));
  });
});

// ─── Execution — unknown tool ─────────────────────────────────────────────────

describe('ToolRegistry.execute — unknown tool', () => {
  it('returns error result for unknown tool name', async () => {
    const registry = new ToolRegistry();
    const result = await registry.execute(
      { id: 'x', name: 'no-such-tool', arguments: {} },
      makeContext(),
    );
    expect(result.status).toBe('error');
    expect(result.error).toMatch(/unknown tool/i);
  });
});

// ─── Param Validation ────────────────────────────────────────────────────────

describe('ToolRegistry.execute — param validation', () => {
  it('returns error when required param is missing', async () => {
    const registry = new ToolRegistry();
    registry.register(makeTool('needs-value'));
    const result = await registry.execute(
      { id: 'x', name: 'needs-value', arguments: {} }, // missing 'value'
      makeContext(),
    );
    expect(result.status).toBe('error');
    expect(result.error).toMatch(/value/);
  });

  it('passes when required param is present', async () => {
    const registry = new ToolRegistry();
    registry.register(makeTool('needs-value'));
    const result = await registry.execute(
      { id: 'x', name: 'needs-value', arguments: { value: 'ok' } },
      makeContext(),
    );
    expect(result.status).toBe('success');
  });

  it('skips validation when schema has no required array', async () => {
    const registry = new ToolRegistry();
    registry.register({
      name: 'optional-all',
      description: 'no required fields',
      parameters: {
        type: 'object',
        properties: { x: { type: 'string' } },
        // no required array
      },
      handler: async () => ({ status: 'success' }),
    });
    const result = await registry.execute(
      { id: 'x', name: 'optional-all', arguments: {} },
      makeContext(),
    );
    expect(result.status).toBe('success');
  });
});

// ─── Exception Isolation ─────────────────────────────────────────────────────

describe('ToolRegistry.execute — exception isolation', () => {
  it('handler throws → returns error result, not thrown exception', async () => {
    const registry = new ToolRegistry();
    registry.register({
      name: 'bomb',
      description: 'always throws',
      parameters: { type: 'object', required: [] },
      handler: async () => {
        throw new Error('KABOOM');
      },
    });

    const result = await registry.execute(
      { id: 'x', name: 'bomb', arguments: {} },
      makeContext(),
    );

    expect(result.status).toBe('error');
    expect(result.error).toContain('KABOOM');
  });

  it('handler rejects with non-Error value → still returns error result', async () => {
    const registry = new ToolRegistry();
    registry.register({
      name: 'bad-reject',
      description: 'rejects with string',
      parameters: { type: 'object', required: [] },
      handler: async () => {
        // eslint-disable-next-line @typescript-eslint/no-throw-literal
        throw 'oops string';
      },
    });

    const result = await registry.execute(
      { id: 'x', name: 'bad-reject', arguments: {} },
      makeContext(),
    );

    expect(result.status).toBe('error');
    expect(result.error).toContain('oops string');
  });
});

// ─── ToolResult shape ─────────────────────────────────────────────────────────

describe('ToolResult shape', () => {
  it('success result has status=success', async () => {
    const registry = new ToolRegistry();
    registry.register({
      name: 'ok',
      description: 'ok',
      parameters: { type: 'object', required: [] },
      handler: async (): Promise<ToolResult> => ({ status: 'success', data: 42 }),
    });
    const result = await registry.execute({ id: 'x', name: 'ok', arguments: {} }, makeContext());
    expect(result.status).toBe('success');
    expect(result.data).toBe(42);
  });

  it('error result has status=error and error string', async () => {
    const registry = new ToolRegistry();
    registry.register({
      name: 'fail',
      description: 'fail',
      parameters: { type: 'object', required: [] },
      handler: async (): Promise<ToolResult> => ({
        status: 'error',
        error: 'intentional failure',
      }),
    });
    const result = await registry.execute(
      { id: 'x', name: 'fail', arguments: {} },
      makeContext(),
    );
    expect(result.status).toBe('error');
    expect(result.error).toBe('intentional failure');
  });
});
