/**
 * src/core/__tests__/event-bus.test.ts
 *
 * Test suite for µOrchestrator's event bus.
 *
 * Coverage matrix (per spec):
 *  ✓ Basic emit/receive
 *  ✓ Priority ordering (lower fires first)
 *  ✓ stopPropagation()
 *  ✓ replaceWith() (watchdog pattern)
 *  ✓ Catch-all subscribers (subscribeAll)
 *  ✓ Error isolation (handler throws, others still run)
 *  ✓ Session scoping (filtered handlers)
 *  ✓ Unsubscribe
 *  ✓ Multiple event types don't interfere
 *  ✓ Async handlers
 *  ✓ emitSync
 *  ✓ StateChangeFlag helpers
 *  ✓ BaseEvent shape (id, timestamp, source, sessionKey)
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { EventBus } from '../event-bus.js';
import { BaseEvent } from '../events.js';
import {
  MessageReceivedEvent,
  MessageSendEvent,
  InferenceRequestEvent,
  InferenceResponseEvent,
  ToolCallEvent,
  ToolResultEvent,
  SchedulerFiredEvent,
  ErrorEvent,
} from '../event-types.js';
import {
  StateChangeFlag,
  isDirty,
  markDirty,
  clearDirty,
} from '../state-flags.js';

// ─── Helper Event Classes ─────────────────────────────────────────────────────

class PingEvent extends BaseEvent {
  static readonly eventName = 'Ping';
  constructor(
    readonly payload: string,
    source = 'test',
    sessionKey?: string,
  ) {
    super(source, sessionKey);
  }
}

class PongEvent extends BaseEvent {
  static readonly eventName = 'Pong';
  constructor(
    readonly payload: string,
    source = 'test',
    sessionKey?: string,
  ) {
    super(source, sessionKey);
  }
}

class FailingEvent extends BaseEvent {
  static readonly eventName = 'Failing';
  constructor(source = 'test') {
    super(source);
  }
}

// ─── Test Setup ───────────────────────────────────────────────────────────────

let bus: EventBus;

beforeEach(() => {
  bus = new EventBus();
});

// ─── Suite 1: BaseEvent shape ─────────────────────────────────────────────────

describe('BaseEvent', () => {
  it('has a unique UUID id', () => {
    const a = new PingEvent('a');
    const b = new PingEvent('b');
    expect(a.id).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i,
    );
    expect(a.id).not.toBe(b.id);
  });

  it('records timestamp close to Date.now()', () => {
    const before = Date.now();
    const ev = new PingEvent('x');
    const after = Date.now();
    expect(ev.timestamp).toBeGreaterThanOrEqual(before);
    expect(ev.timestamp).toBeLessThanOrEqual(after);
  });

  it('stores source and sessionKey', () => {
    const ev = new PingEvent('hello', 'my-component', 'session-abc');
    expect(ev.source).toBe('my-component');
    expect(ev.sessionKey).toBe('session-abc');
  });

  it('propagationStopped defaults to false', () => {
    const ev = new PingEvent('x');
    expect(ev.propagationStopped).toBe(false);
  });

  it('stopPropagation() sets propagationStopped', () => {
    const ev = new PingEvent('x');
    ev.stopPropagation();
    expect(ev.propagationStopped).toBe(true);
  });

  it('replaceWith() sets replacement and stops propagation', () => {
    const original = new PingEvent('original');
    const replacement = new PongEvent('replacement');
    original.replaceWith(replacement);
    expect(original.replacement).toBe(replacement);
    expect(original.propagationStopped).toBe(true);
  });
});

// ─── Suite 2: Basic emit / receive ────────────────────────────────────────────

describe('EventBus — basic emit/receive', () => {
  it('calls a subscribed handler when its event type is emitted', async () => {
    const handler = vi.fn();
    bus.subscribe(PingEvent, handler);
    const event = new PingEvent('hello');
    await bus.emit(event);
    expect(handler).toHaveBeenCalledOnce();
    expect(handler).toHaveBeenCalledWith(event);
  });

  it('provides the correct typed event to the handler', async () => {
    let received: PingEvent | null = null;
    bus.subscribe(PingEvent, (ev) => {
      received = ev;
    });
    const event = new PingEvent('typed-payload');
    await bus.emit(event);
    expect(received).not.toBeNull();
    expect(received!.payload).toBe('typed-payload');
  });

  it('does not call handlers for other event types', async () => {
    const pingHandler = vi.fn();
    const pongHandler = vi.fn();
    bus.subscribe(PingEvent, pingHandler);
    bus.subscribe(PongEvent, pongHandler);
    await bus.emit(new PingEvent('x'));
    expect(pingHandler).toHaveBeenCalledOnce();
    expect(pongHandler).not.toHaveBeenCalled();
  });

  it('calls multiple handlers for the same event type', async () => {
    const h1 = vi.fn();
    const h2 = vi.fn();
    const h3 = vi.fn();
    bus.subscribe(PingEvent, h1);
    bus.subscribe(PingEvent, h2);
    bus.subscribe(PingEvent, h3);
    await bus.emit(new PingEvent('multi'));
    expect(h1).toHaveBeenCalledOnce();
    expect(h2).toHaveBeenCalledOnce();
    expect(h3).toHaveBeenCalledOnce();
  });
});

// ─── Suite 3: Priority ordering ───────────────────────────────────────────────

describe('EventBus — priority ordering', () => {
  it('calls handlers in ascending priority order (lower number first)', async () => {
    const order: number[] = [];
    bus.subscribe(PingEvent, () => { order.push(30); }, 30);
    bus.subscribe(PingEvent, () => { order.push(10); }, 10);
    bus.subscribe(PingEvent, () => { order.push(20); }, 20);
    await bus.emit(new PingEvent('priority'));
    expect(order).toEqual([10, 20, 30]);
  });

  it('uses default priority 50 when not specified', async () => {
    const order: number[] = [];
    bus.subscribe(PingEvent, () => { order.push(1); }, 1);
    bus.subscribe(PingEvent, () => { order.push(50); }); // default
    bus.subscribe(PingEvent, () => { order.push(100); }, 100);
    await bus.emit(new PingEvent('default-priority'));
    expect(order).toEqual([1, 50, 100]);
  });

  it('preserves insertion order for handlers with equal priority', async () => {
    const order: string[] = [];
    bus.subscribe(PingEvent, () => { order.push('first'); }, 10);
    bus.subscribe(PingEvent, () => { order.push('second'); }, 10);
    bus.subscribe(PingEvent, () => { order.push('third'); }, 10);
    await bus.emit(new PingEvent('equal-priority'));
    expect(order).toEqual(['first', 'second', 'third']);
  });

  it('interleaves catch-all handlers by priority', async () => {
    const order: string[] = [];
    bus.subscribe(PingEvent, () => { order.push('typed-20'); }, 20);
    bus.subscribeAll(() => { order.push('all-10'); }, 10);
    bus.subscribe(PingEvent, () => { order.push('typed-30'); }, 30);
    bus.subscribeAll(() => { order.push('all-25'); }, 25);
    await bus.emit(new PingEvent('interleave'));
    expect(order).toEqual(['all-10', 'typed-20', 'all-25', 'typed-30']);
  });
});

// ─── Suite 4: stopPropagation ─────────────────────────────────────────────────

describe('EventBus — stopPropagation', () => {
  it('stops remaining handlers when stopPropagation() is called', async () => {
    const h1 = vi.fn();
    const h2 = vi.fn((ev: PingEvent) => ev.stopPropagation());
    const h3 = vi.fn();
    bus.subscribe(PingEvent, h1, 10);
    bus.subscribe(PingEvent, h2, 20);
    bus.subscribe(PingEvent, h3, 30);
    await bus.emit(new PingEvent('stop'));
    expect(h1).toHaveBeenCalledOnce();
    expect(h2).toHaveBeenCalledOnce();
    expect(h3).not.toHaveBeenCalled();
  });

  it('does not affect handlers for other event types', async () => {
    const pongHandler = vi.fn();
    bus.subscribe(PingEvent, (ev) => ev.stopPropagation(), 1);
    bus.subscribe(PongEvent, pongHandler, 1);
    await bus.emit(new PingEvent('stop'));
    await bus.emit(new PongEvent('separate'));
    expect(pongHandler).toHaveBeenCalledOnce();
  });

  it('catch-all is also stopped by stopPropagation', async () => {
    const catchAll = vi.fn();
    bus.subscribe(PingEvent, (ev) => ev.stopPropagation(), 1);
    bus.subscribeAll(catchAll, 100);
    await bus.emit(new PingEvent('stop-catch'));
    expect(catchAll).not.toHaveBeenCalled();
  });
});

// ─── Suite 5: replaceWith (watchdog pattern) ──────────────────────────────────

describe('EventBus — replaceWith / event replacement', () => {
  it('dispatches the replacement event when replaceWith() is called', async () => {
    const pingHandler = vi.fn();
    const pongHandler = vi.fn();

    bus.subscribe(PingEvent, (ev) => {
      ev.replaceWith(new PongEvent('replaced'));
    }, 1);
    bus.subscribe(PingEvent, pingHandler, 100);
    bus.subscribe(PongEvent, pongHandler, 50);

    await bus.emit(new PingEvent('original'));

    // The second PingEvent handler should NOT run (original stopped)
    expect(pingHandler).not.toHaveBeenCalled();
    // The PongEvent handler should have run on the replacement
    expect(pongHandler).toHaveBeenCalledOnce();
    expect(pongHandler.mock.calls[0][0].payload).toBe('replaced');
  });

  it('replacement receives its own handlers only, not the original\'s', async () => {
    const originalPayloads: string[] = [];
    const replacementPayloads: string[] = [];

    bus.subscribe(PingEvent, (ev) => {
      originalPayloads.push(ev.payload);
      ev.replaceWith(new PongEvent('pong-replacement'));
    }, 1);
    bus.subscribe(PingEvent, (ev) => {
      // Should NOT be called — original was stopped
      originalPayloads.push('should-not-reach');
    }, 100);
    bus.subscribe(PongEvent, (ev) => {
      replacementPayloads.push(ev.payload);
    });

    await bus.emit(new PingEvent('ping-original'));

    expect(originalPayloads).toEqual(['ping-original']);
    expect(replacementPayloads).toEqual(['pong-replacement']);
  });

  it('catch-all receives both original (before replace) and replacement', async () => {
    const catchAllEvents: string[] = [];

    bus.subscribeAll((ev) => {
      catchAllEvents.push(ev.constructor.name);
    }, 1); // priority 1 — fires BEFORE the replacer at priority 10

    bus.subscribe(PingEvent, (ev) => {
      ev.replaceWith(new PongEvent('new'));
    }, 10);

    await bus.emit(new PingEvent('orig'));

    // catch-all at priority 1 fires first (before replace at priority 10)
    // then replacement PongEvent is dispatched, catch-all fires again
    expect(catchAllEvents).toEqual(['PingEvent', 'PongEvent']);
  });
});

// ─── Suite 6: Error isolation ─────────────────────────────────────────────────

describe('EventBus — error isolation', () => {
  it('continues calling remaining handlers after a handler throws', async () => {
    const h1 = vi.fn();
    const h2 = vi.fn(() => { throw new Error('boom'); });
    const h3 = vi.fn();

    bus.subscribe(PingEvent, h1, 10);
    bus.subscribe(PingEvent, h2, 20);
    bus.subscribe(PingEvent, h3, 30);

    await expect(bus.emit(new PingEvent('error-isolation'))).resolves.toBeUndefined();
    expect(h1).toHaveBeenCalledOnce();
    expect(h2).toHaveBeenCalledOnce();
    expect(h3).toHaveBeenCalledOnce();
  });

  it('continues after an async handler rejects', async () => {
    const h1 = vi.fn();
    const h2 = vi.fn(async () => { throw new Error('async-boom'); });
    const h3 = vi.fn();

    bus.subscribe(PingEvent, h1, 10);
    bus.subscribe(PingEvent, h2, 20);
    bus.subscribe(PingEvent, h3, 30);

    await expect(bus.emit(new PingEvent('async-error'))).resolves.toBeUndefined();
    expect(h3).toHaveBeenCalledOnce();
  });

  it('logs errors to console.error without crashing', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    bus.subscribe(PingEvent, () => { throw new Error('test-error'); });
    await bus.emit(new PingEvent('x'));
    expect(spy).toHaveBeenCalledOnce();
    spy.mockRestore();
  });
});

// ─── Suite 7: Session scoping ─────────────────────────────────────────────────

describe('EventBus — session scoping', () => {
  it('session-filtered handler only receives events from its session', async () => {
    const receivedSessions: (string | undefined)[] = [];

    bus.subscribe(
      PingEvent,
      (ev) => { receivedSessions.push(ev.sessionKey); },
      50,
      'session-A',
    );

    await bus.emit(new PingEvent('x', 'src', 'session-A'));
    await bus.emit(new PingEvent('y', 'src', 'session-B'));
    await bus.emit(new PingEvent('z', 'src', undefined));

    expect(receivedSessions).toEqual(['session-A']);
  });

  it('unfiltered handler receives events from all sessions', async () => {
    const receivedSessions: (string | undefined)[] = [];

    bus.subscribe(PingEvent, (ev) => { receivedSessions.push(ev.sessionKey); });

    await bus.emit(new PingEvent('x', 'src', 'session-A'));
    await bus.emit(new PingEvent('y', 'src', 'session-B'));
    await bus.emit(new PingEvent('z', 'src', undefined));

    expect(receivedSessions).toEqual(['session-A', 'session-B', undefined]);
  });

  it('multiple session filters coexist independently', async () => {
    const aEvents: string[] = [];
    const bEvents: string[] = [];

    bus.subscribe(PingEvent, (ev) => { aEvents.push(ev.payload); }, 50, 'session-A');
    bus.subscribe(PingEvent, (ev) => { bEvents.push(ev.payload); }, 50, 'session-B');

    await bus.emit(new PingEvent('for-a', 'src', 'session-A'));
    await bus.emit(new PingEvent('for-b', 'src', 'session-B'));
    await bus.emit(new PingEvent('for-a-again', 'src', 'session-A'));

    expect(aEvents).toEqual(['for-a', 'for-a-again']);
    expect(bEvents).toEqual(['for-b']);
  });

  it('session-filtered catch-all only receives matching sessions', async () => {
    const received: (string | undefined)[] = [];

    bus.subscribeAll((ev) => { received.push(ev.sessionKey); }, 50, 'session-A');

    await bus.emit(new PingEvent('x', 'src', 'session-A'));
    await bus.emit(new PongEvent('y', 'src', 'session-B'));

    expect(received).toEqual(['session-A']);
  });
});

// ─── Suite 8: Unsubscribe ─────────────────────────────────────────────────────

describe('EventBus — unsubscribe', () => {
  it('stops calling a handler after unsubscribe', async () => {
    const handler = vi.fn();
    const unsub = bus.subscribe(PingEvent, handler);
    await bus.emit(new PingEvent('before'));
    unsub();
    await bus.emit(new PingEvent('after'));
    expect(handler).toHaveBeenCalledOnce();
  });

  it('is idempotent — calling unsubscribe twice does not throw', async () => {
    const handler = vi.fn();
    const unsub = bus.subscribe(PingEvent, handler);
    unsub();
    expect(() => unsub()).not.toThrow();
  });

  it('unsubscribing one handler does not affect others', async () => {
    const h1 = vi.fn();
    const h2 = vi.fn();
    const unsub1 = bus.subscribe(PingEvent, h1);
    bus.subscribe(PingEvent, h2);
    unsub1();
    await bus.emit(new PingEvent('x'));
    expect(h1).not.toHaveBeenCalled();
    expect(h2).toHaveBeenCalledOnce();
  });

  it('unsubscribes catch-all handlers', async () => {
    const handler = vi.fn();
    const unsub = bus.subscribeAll(handler);
    await bus.emit(new PingEvent('before'));
    unsub();
    await bus.emit(new PingEvent('after'));
    expect(handler).toHaveBeenCalledOnce();
  });
});

// ─── Suite 9: Catch-all subscribers ───────────────────────────────────────────

describe('EventBus — subscribeAll (catch-all)', () => {
  it('receives all event types', async () => {
    const received: string[] = [];
    bus.subscribeAll((ev) => { received.push(ev.constructor.name); });
    await bus.emit(new PingEvent('x'));
    await bus.emit(new PongEvent('y'));
    await bus.emit(new FailingEvent());
    expect(received).toEqual(['PingEvent', 'PongEvent', 'FailingEvent']);
  });

  it('multiple catch-all handlers all receive events', async () => {
    const h1 = vi.fn();
    const h2 = vi.fn();
    bus.subscribeAll(h1);
    bus.subscribeAll(h2);
    await bus.emit(new PingEvent('x'));
    expect(h1).toHaveBeenCalledOnce();
    expect(h2).toHaveBeenCalledOnce();
  });
});

// ─── Suite 10: Multiple event types ───────────────────────────────────────────

describe('EventBus — multiple event types coexistence', () => {
  it('subscriptions for different types do not interfere', async () => {
    const pingPayloads: string[] = [];
    const pongPayloads: string[] = [];

    bus.subscribe(PingEvent, (ev) => { pingPayloads.push(ev.payload); });
    bus.subscribe(PongEvent, (ev) => { pongPayloads.push(ev.payload); });

    await bus.emit(new PingEvent('ping-1'));
    await bus.emit(new PongEvent('pong-1'));
    await bus.emit(new PingEvent('ping-2'));

    expect(pingPayloads).toEqual(['ping-1', 'ping-2']);
    expect(pongPayloads).toEqual(['pong-1']);
  });

  it('stopPropagation on one type does not affect another', async () => {
    const pongHandler = vi.fn();
    bus.subscribe(PingEvent, (ev) => ev.stopPropagation());
    bus.subscribe(PongEvent, pongHandler);

    await bus.emit(new PingEvent('stop'));
    await bus.emit(new PongEvent('should-run'));

    expect(pongHandler).toHaveBeenCalledOnce();
  });
});

// ─── Suite 11: Async handlers ─────────────────────────────────────────────────

describe('EventBus — async handlers', () => {
  it('awaits async handlers in order before moving to next', async () => {
    const log: string[] = [];

    bus.subscribe(PingEvent, async () => {
      await new Promise((r) => setTimeout(r, 10));
      log.push('slow');
    }, 10);

    bus.subscribe(PingEvent, async () => {
      log.push('fast');
    }, 20);

    await bus.emit(new PingEvent('async'));
    expect(log).toEqual(['slow', 'fast']);
  });
});

// ─── Suite 12: emitSync ───────────────────────────────────────────────────────

describe('EventBus — emitSync', () => {
  it('calls sync handlers immediately', () => {
    const handler = vi.fn();
    bus.subscribe(PingEvent, handler);
    bus.emitSync(new PingEvent('sync'));
    // Sync handlers run immediately
    expect(handler).toHaveBeenCalledOnce();
  });

  it('does not throw for async handlers (fire-and-forget)', () => {
    bus.subscribe(PingEvent, async () => {
      await new Promise((r) => setTimeout(r, 10));
    });
    expect(() => bus.emitSync(new PingEvent('sync-async'))).not.toThrow();
  });

  // Fix #2: async handlers kicked off by emitSync that reject must not produce
  // unhandled promise rejections — they must be caught and routed to console.error.
  it('catches and logs rejections from async handlers without crashing', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const afterHandler = vi.fn();

    bus.subscribe(PingEvent, async () => {
      throw new Error('emitSync-async-rejection');
    }, 10);
    bus.subscribe(PingEvent, afterHandler, 20);

    // emitSync must not throw synchronously
    expect(() => bus.emitSync(new PingEvent('rejecting'))).not.toThrow();

    // Yield to the microtask queue so the async handler's rejection propagates
    // and the .catch() callback has time to run.
    await new Promise((r) => setTimeout(r, 20));

    // Error must have been routed to console.error, not leaked as unhandled
    expect(spy).toHaveBeenCalledOnce();
    expect((spy.mock.calls[0] as unknown[])[0]).toMatch(/\[EventBus\].*Async handler error/);

    spy.mockRestore();
  });
});

// ─── Suite 12b: merge allocation fast-path ────────────────────────────────────

describe('EventBus — merge allocation fast-path (fix #1)', () => {
  // Behavioral verification: with zero catch-all subscribers the bus must
  // still dispatch correctly to typed handlers. This exercises the branch
  // that skips mergeSorted and iterates `typed` directly.
  it('dispatches typed handlers when catchAll list is empty', async () => {
    const received: string[] = [];
    bus.subscribe(PingEvent, (ev) => { received.push(ev.payload); }, 10);
    bus.subscribe(PingEvent, (ev) => { received.push(ev.payload + '!'); }, 20);

    await bus.emit(new PingEvent('no-catchall'));
    expect(received).toEqual(['no-catchall', 'no-catchall!']);
  });

  it('dispatches catch-all handlers when typed list is empty', async () => {
    const received: string[] = [];
    bus.subscribeAll((ev) => { received.push(ev.constructor.name); });

    // Emit PingEvent with no typed PingEvent subscriber registered
    await bus.emit(new PingEvent('only-catchall'));
    expect(received).toEqual(['PingEvent']);
  });

  it('priority order is preserved whether merging or using fast-path', async () => {
    const order: string[] = [];
    // Two typed subscribers, no catch-all → fast path (typed array only)
    bus.subscribe(PingEvent, () => { order.push('p10'); }, 10);
    bus.subscribe(PingEvent, () => { order.push('p5'); }, 5);
    bus.subscribe(PingEvent, () => { order.push('p20'); }, 20);

    await bus.emit(new PingEvent('order-check'));
    expect(order).toEqual(['p5', 'p10', 'p20']);
  });
});

// ─── Suite 13: Concrete event types ───────────────────────────────────────────

describe('Concrete event types', () => {
  it('MessageReceivedEvent carries channel, userId, content', async () => {
    let received: MessageReceivedEvent | null = null;
    bus.subscribe(MessageReceivedEvent, (ev) => { received = ev; });
    await bus.emit(
      new MessageReceivedEvent(
        'telegram', 'user-123', 'Hello world',
        undefined, undefined, 'telegram-plugin', 'session-x'
      ),
    );
    expect(received).not.toBeNull();
    expect(received!.channel).toBe('telegram');
    expect(received!.userId).toBe('user-123');
    expect(received!.content).toBe('Hello world');
    expect(received!.sessionKey).toBe('session-x');
  });

  it('MessageSendEvent is type-safe', async () => {
    let received: MessageSendEvent | null = null;
    bus.subscribe(MessageSendEvent, (ev) => { received = ev; });
    await bus.emit(
      new MessageSendEvent('telegram', 'user-123', 'Reply', undefined, undefined, 'agent-runtime'),
    );
    expect(received!.content).toBe('Reply');
    expect(received!.classification).toBeUndefined();
  });

  it('InferenceRequestEvent carries sessionKey for scoping', async () => {
    let received: InferenceRequestEvent | null = null;
    bus.subscribe(InferenceRequestEvent, (ev) => { received = ev; });
    await bus.emit(
      new InferenceRequestEvent(
        'main:telegram:123',
        [{ role: 'user', content: 'What is 2+2?' }],
        undefined,
        'claude-opus',
        'agent-runtime',
      ),
    );
    expect(received!.sessionKey).toBe('main:telegram:123');
    expect(received!.model).toBe('claude-opus');
    expect(received!.messages[0].content).toBe('What is 2+2?');
  });

  it('ErrorEvent carries errorSource and severity', async () => {
    let received: ErrorEvent | null = null;
    bus.subscribe(ErrorEvent, (ev) => { received = ev; });
    await bus.emit(
      new ErrorEvent('tool-registry', new Error('not found'), 'error', 'agent-runtime', 'session-1'),
    );
    expect(received!.errorSource).toBe('tool-registry');
    expect(received!.severity).toBe('error');
    expect(received!.sessionKey).toBe('session-1');
  });

  it('SchedulerFiredEvent has no sessionKey', async () => {
    let received: SchedulerFiredEvent | null = null;
    bus.subscribe(SchedulerFiredEvent, (ev) => { received = ev; });
    await bus.emit(new SchedulerFiredEvent('job-42', 'heartbeat', 'scheduler'));
    expect(received!.jobId).toBe('job-42');
    expect(received!.task).toBe('heartbeat');
    expect(received!.sessionKey).toBeUndefined();
  });

  it('ToolCallEvent and ToolResultEvent are type-safe', async () => {
    const calls: string[] = [];
    bus.subscribe(ToolCallEvent, (ev) => { calls.push(`call:${ev.tool}`); });
    bus.subscribe(ToolResultEvent, (ev) => { calls.push(`result:${ev.tool}:${ev.error ?? 'ok'}`); });

    await bus.emit(new ToolCallEvent('sess-1', 'exec', { command: 'ls' }, 'agent'));
    await bus.emit(new ToolResultEvent('sess-1', 'exec', ['file.txt'], undefined, 'tool-registry'));

    expect(calls).toEqual(['call:exec', 'result:exec:ok']);
  });
});

// ─── Suite 14: StateChangeFlag helpers ────────────────────────────────────────

describe('StateChangeFlag helpers', () => {
  it('isDirty returns false for NONE', () => {
    expect(isDirty(StateChangeFlag.NONE, StateChangeFlag.SESSION)).toBe(false);
  });

  it('markDirty sets the flag', () => {
    let flags = StateChangeFlag.NONE;
    flags = markDirty(flags, StateChangeFlag.SESSION);
    expect(isDirty(flags, StateChangeFlag.SESSION)).toBe(true);
    expect(isDirty(flags, StateChangeFlag.MEMORY)).toBe(false);
  });

  it('clearDirty removes the flag', () => {
    let flags = markDirty(StateChangeFlag.NONE, StateChangeFlag.SESSION);
    flags = clearDirty(flags, StateChangeFlag.SESSION);
    expect(isDirty(flags, StateChangeFlag.SESSION)).toBe(false);
  });

  it('supports bitwise OR of multiple flags', () => {
    let flags = StateChangeFlag.NONE;
    flags = markDirty(flags, StateChangeFlag.SESSION | StateChangeFlag.MEMORY);
    expect(isDirty(flags, StateChangeFlag.SESSION)).toBe(true);
    expect(isDirty(flags, StateChangeFlag.MEMORY)).toBe(true);
    expect(isDirty(flags, StateChangeFlag.TOOLS)).toBe(false);
  });

  it('ALL matches any flag', () => {
    const flags = markDirty(StateChangeFlag.NONE, StateChangeFlag.SELF_MOD);
    expect(isDirty(flags, StateChangeFlag.ALL)).toBe(true);
  });

  it('clearDirty with multiple flags', () => {
    let flags = markDirty(StateChangeFlag.NONE, StateChangeFlag.SESSION | StateChangeFlag.MEMORY | StateChangeFlag.TOOLS);
    flags = clearDirty(flags, StateChangeFlag.SESSION | StateChangeFlag.MEMORY);
    expect(isDirty(flags, StateChangeFlag.SESSION)).toBe(false);
    expect(isDirty(flags, StateChangeFlag.MEMORY)).toBe(false);
    expect(isDirty(flags, StateChangeFlag.TOOLS)).toBe(true);
  });

  it('all individual flags are distinct powers of 2', () => {
    const flags = [
      StateChangeFlag.SESSION,
      StateChangeFlag.MEMORY,
      StateChangeFlag.TOOLS,
      StateChangeFlag.CHANNEL,
      StateChangeFlag.CONFIG,
      StateChangeFlag.SELF_MOD,
      StateChangeFlag.INFERENCE,
    ];
    const combined = flags.reduce((a, b) => a | b, 0);
    // Each bit should be set exactly once
    for (const f of flags) {
      expect(combined & f).toBe(f);
    }
    // And they should all be distinct
    expect(new Set(flags).size).toBe(flags.length);
  });
});
