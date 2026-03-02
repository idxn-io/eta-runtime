import { describe, test, expect, beforeEach } from 'vitest';
import { TaskRegistry, type TaskHandler } from '../task-registry.js';

// ── Helpers ───────────────────────────────────────────────────────────────────

function makeHandler(returnValue: unknown = 'ok'): TaskHandler {
  return async (_taskType, _params) => ({
    result: returnValue,
    durationMs: 1,
  });
}

describe('TaskRegistry', () => {
  let registry: TaskRegistry;

  beforeEach(() => {
    registry = new TaskRegistry();
  });

  // ── Basic registration ──────────────────────────────────────────────────

  test('register and resolve a module handler', () => {
    registry.registerModule('echo', makeHandler(), 'test-module');
    const reg = registry.resolve('echo');
    expect(reg).not.toBeNull();
    expect(reg!.source).toBe('test-module');
    expect(reg!.taskType).toBe('echo');
  });

  test('register and resolve a service handler', () => {
    registry.registerService('tts', makeHandler(), 'voicebox');
    const reg = registry.resolve('tts');
    expect(reg).not.toBeNull();
    expect(reg!.source).toBe('service:voicebox');
  });

  test('resolve returns null for unknown task type', () => {
    expect(registry.resolve('nonexistent')).toBeNull();
  });

  test('has() returns true for registered, false for unknown', () => {
    registry.registerModule('echo', makeHandler(), 'test-module');
    expect(registry.has('echo')).toBe(true);
    expect(registry.has('nonexistent')).toBe(false);
  });

  // ── Priority ────────────────────────────────────────────────────────────

  test('module handler takes priority over service handler', async () => {
    registry.registerService('render', makeHandler('service-result'), 'renderer');
    registry.registerModule('render', makeHandler('module-result'), 'my-module');

    const reg = registry.resolve('render');
    expect(reg).not.toBeNull();
    expect(reg!.source).toBe('my-module');

    const { result } = await reg!.handler('render', {});
    expect(result).toBe('module-result');
  });

  test('service handler is still accessible after module override via list()', () => {
    registry.registerService('render', makeHandler(), 'renderer');
    registry.registerModule('render', makeHandler(), 'my-module');

    // list() only shows the effective handler (module wins)
    const list = registry.list();
    const renderEntry = list.find(e => e.taskType === 'render');
    expect(renderEntry).toBeDefined();
    expect(renderEntry!.source).toBe('my-module');
  });

  // ── Deregistration ──────────────────────────────────────────────────────

  test('deregisterModule removes the handler', () => {
    registry.registerModule('echo', makeHandler(), 'test-module');
    expect(registry.has('echo')).toBe(true);
    registry.deregisterModule('echo', 'test-module');
    expect(registry.has('echo')).toBe(false);
  });

  test('deregisterModule only removes if source matches', () => {
    registry.registerModule('echo', makeHandler(), 'test-module');
    registry.deregisterModule('echo', 'other-module');
    expect(registry.has('echo')).toBe(true);
  });

  test('deregisterModule unsub function works', () => {
    const unsub = registry.registerModule('echo', makeHandler(), 'test-module');
    expect(registry.has('echo')).toBe(true);
    unsub();
    expect(registry.has('echo')).toBe(false);
  });

  test('deregisterAllFromModule removes all handlers from a module', () => {
    registry.registerModule('echo', makeHandler(), 'my-module');
    registry.registerModule('ping', makeHandler(), 'my-module');
    registry.registerModule('other', makeHandler(), 'other-module');

    expect(registry.size).toBe(3);

    const removed = registry.deregisterAllFromModule('my-module');
    expect(removed).toBe(2);
    expect(registry.has('echo')).toBe(false);
    expect(registry.has('ping')).toBe(false);
    expect(registry.has('other')).toBe(true);
  });

  test('deregistering module handler falls back to service handler', async () => {
    registry.registerService('render', makeHandler('service'), 'renderer');
    registry.registerModule('render', makeHandler('module'), 'my-module');

    // Module handler active
    let reg = registry.resolve('render');
    expect((await reg!.handler('render', {})).result).toBe('module');

    // Remove module handler — should fall back to service
    registry.deregisterModule('render', 'my-module');
    reg = registry.resolve('render');
    expect(reg).not.toBeNull();
    expect(reg!.source).toBe('service:renderer');
    expect((await reg!.handler('render', {})).result).toBe('service');
  });

  // ── Handler execution ───────────────────────────────────────────────────

  test('handler receives taskType and params', async () => {
    let receivedType: string | undefined;
    let receivedParams: Record<string, unknown> | undefined;

    registry.registerModule('echo', async (taskType, params) => {
      receivedType = taskType;
      receivedParams = params;
      return { result: params, durationMs: 0 };
    }, 'test-module');

    const reg = registry.resolve('echo');
    await reg!.handler('echo', { foo: 'bar', count: 42 });

    expect(receivedType).toBe('echo');
    expect(receivedParams).toEqual({ foo: 'bar', count: 42 });
  });

  // ── Introspection ───────────────────────────────────────────────────────

  test('list() returns all registered handlers sorted by taskType', () => {
    registry.registerService('tts', makeHandler(), 'voicebox');
    registry.registerModule('echo', makeHandler(), 'test-module');
    registry.registerModule('zzz', makeHandler(), 'test-module');

    const list = registry.list();
    expect(list).toHaveLength(3);
    expect(list[0].taskType).toBe('echo');
    expect(list[1].taskType).toBe('tts');
    expect(list[2].taskType).toBe('zzz');
  });

  test('list() shows module handler when it overrides service handler', () => {
    registry.registerService('render', makeHandler(), 'renderer');
    registry.registerModule('render', makeHandler(), 'my-module');

    const list = registry.list();
    expect(list).toHaveLength(1);
    expect(list[0].source).toBe('my-module');
  });

  test('size counts unique task types', () => {
    expect(registry.size).toBe(0);
    registry.registerService('tts', makeHandler(), 'voicebox');
    expect(registry.size).toBe(1);
    registry.registerModule('echo', makeHandler(), 'test-module');
    expect(registry.size).toBe(2);
    // Override tts with module — still 2 unique types
    registry.registerModule('tts', makeHandler(), 'test-module');
    expect(registry.size).toBe(2);
  });

  // ── Edge cases ──────────────────────────────────────────────────────────

  test('registering same task type from different modules replaces', () => {
    registry.registerModule('echo', makeHandler('first'), 'module-a');
    registry.registerModule('echo', makeHandler('second'), 'module-b');

    const reg = registry.resolve('echo');
    expect(reg!.source).toBe('module-b');
  });

  test('deregisterAllFromModule returns 0 for unknown module', () => {
    registry.registerModule('echo', makeHandler(), 'test-module');
    expect(registry.deregisterAllFromModule('unknown-module')).toBe(0);
  });

  test('registeredAt timestamp is present and reasonable', () => {
    const before = Date.now();
    registry.registerModule('echo', makeHandler(), 'test-module');
    const after = Date.now();

    const reg = registry.resolve('echo');
    expect(reg!.registeredAt).toBeGreaterThanOrEqual(before);
    expect(reg!.registeredAt).toBeLessThanOrEqual(after);
  });
});
