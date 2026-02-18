/**
 * src/core/event-bus.ts
 *
 * µOrchestrator's typed event bus — the spine of the system.
 * Every component communicates exclusively through this bus.
 *
 * Key design decisions (from graphcs EventDispatcher heritage):
 *
 * 1. CLASS-BASED TYPING — subscribers register against the class constructor,
 *    not a string key. TypeScript infers the handler's event type automatically.
 *
 * 2. PRIORITY-ORDERED DISPATCH — subscribers are stored in a sorted array.
 *    Insertion uses binary search (O(log n)), so dispatch is O(n) over the
 *    already-sorted list with zero comparison overhead at emit time.
 *    Lower priority number = fires first (priority 0 fires before priority 100).
 *
 * 3. PROPAGATION STOPPING — the bus checks event.propagationStopped between
 *    each handler call. If set, remaining handlers are skipped.
 *
 * 4. EVENT REPLACEMENT — if a handler calls event.replaceWith(other), the bus
 *    stops the original and dispatches the replacement. This enables the
 *    watchdog pattern: intercept → transform → re-emit.
 *
 * 5. ERROR ISOLATION — handler errors are caught and logged; they do not
 *    prevent remaining handlers from executing.
 *
 * 6. SESSION SCOPING — a handler registered with a sessionKey filter only
 *    receives events whose sessionKey matches. Handlers without a filter
 *    receive all events of the subscribed type.
 *
 * 7. CATCH-ALL — subscribeAll() registers a handler that receives every event
 *    regardless of type, useful for audit/monitoring systems.
 */

import { BaseEvent } from './events.js';

// ─── Types ────────────────────────────────────────────────────────────────────

/** Constructor type for any BaseEvent subclass */
export type EventClass<T extends BaseEvent> = new (...args: never[]) => T;

/** Synchronous or async event handler */
export type EventHandler<T extends BaseEvent> = (event: T) => void | Promise<void>;

/** Call to remove a subscription */
export type Unsubscribe = () => void;

/** Internal subscriber record */
interface Subscriber<T extends BaseEvent> {
  handler: EventHandler<T>;
  priority: number;
  /** When present, only events with a matching sessionKey reach this handler */
  sessionKey?: string;
}

/** Internal catch-all subscriber record */
interface CatchAllSubscriber {
  handler: EventHandler<BaseEvent>;
  priority: number;
  sessionKey?: string;
}

// ─── EventBus ─────────────────────────────────────────────────────────────────

export class EventBus {
  /**
   * Map from event class constructor to its sorted subscriber list.
   * Using the constructor as the map key gives us O(1) lookup by class
   * without string coercion.
   */
  private readonly subscribers = new Map<
    EventClass<BaseEvent>,
    Subscriber<BaseEvent>[]
  >();

  /** Catch-all subscribers (subscribeAll). Sorted by priority. */
  private readonly catchAll: CatchAllSubscriber[] = [];

  // ─── Subscription ───────────────────────────────────────────────────────────

  /**
   * Subscribe to a specific event class.
   *
   * @param eventClass - The class constructor (e.g. MessageReceivedEvent)
   * @param handler    - Called when an event of this type is emitted
   * @param priority   - Lower number fires first. Default 50.
   * @param sessionKey - When provided, only receive events from this session
   * @returns Unsubscribe function; call it to remove this handler
   */
  subscribe<T extends BaseEvent>(
    eventClass: EventClass<T>,
    handler: EventHandler<T>,
    priority = 50,
    sessionKey?: string,
  ): Unsubscribe {
    const key = eventClass as unknown as EventClass<BaseEvent>;
    if (!this.subscribers.has(key)) {
      this.subscribers.set(key, []);
    }

    const list = this.subscribers.get(key)!;
    const record: Subscriber<BaseEvent> = {
      handler: handler as EventHandler<BaseEvent>,
      priority,
      sessionKey,
    };

    insertSorted(list, record);

    return () => {
      const idx = list.indexOf(record);
      if (idx !== -1) list.splice(idx, 1);
    };
  }

  /**
   * Subscribe to ALL events, regardless of type. Useful for audit systems.
   *
   * @param handler    - Called for every emitted event
   * @param priority   - Lower number fires first. Default 50.
   * @param sessionKey - When provided, only receive events from this session
   * @returns Unsubscribe function
   */
  subscribeAll(
    handler: EventHandler<BaseEvent>,
    priority = 50,
    sessionKey?: string,
  ): Unsubscribe {
    const record: CatchAllSubscriber = { handler, priority, sessionKey };
    insertSorted(this.catchAll, record);

    return () => {
      const idx = this.catchAll.indexOf(record);
      if (idx !== -1) this.catchAll.splice(idx, 1);
    };
  }

  // ─── Dispatch ───────────────────────────────────────────────────────────────

  /**
   * Emit an event asynchronously.
   *
   * Handlers are called in priority order. Awaiting each handler in sequence
   * preserves ordering guarantees (async handlers complete before the next runs).
   *
   * If a handler calls event.replaceWith(newEvent), the replacement is emitted
   * immediately via emit() (recursive, but replacement depth is bounded by
   * handler logic — the spec intentionally allows this for the watchdog pattern).
   *
   * @param event - The event to dispatch
   */
  async emit(event: BaseEvent): Promise<void> {
    await this.dispatch(event, false);
  }

  /**
   * Emit an event synchronously (fire-and-forget for async handlers).
   *
   * Use only for lifecycle events where you cannot await (e.g. constructor hooks,
   * cleanup callbacks). Async handlers are kicked off but not awaited.
   *
   * @param event - The event to dispatch
   */
  emitSync(event: BaseEvent): void {
    void this.dispatch(event, true);
  }

  // ─── Internal dispatch ──────────────────────────────────────────────────────

  private async dispatch(event: BaseEvent, sync: boolean): Promise<void> {
    // Collect typed subscribers for this event class
    const key = event.constructor as EventClass<BaseEvent>;
    const typed = this.subscribers.get(key) ?? [];

    // Fix #1: skip merge allocation when catchAll is empty (the common case).
    // Only pay the O(n+m) merge cost when both lists are non-empty.
    const subscribers: ReadonlyArray<Subscriber<BaseEvent> | CatchAllSubscriber> =
      this.catchAll.length === 0 ? typed
      : typed.length === 0       ? this.catchAll
      : mergeSorted(typed, this.catchAll);

    for (const sub of subscribers) {
      // Check propagation before each handler
      if (event.propagationStopped) break;

      // Session scoping: skip if handler has a filter that doesn't match
      if (sub.sessionKey !== undefined && sub.sessionKey !== event.sessionKey) {
        continue;
      }

      // Run the handler with error isolation
      try {
        if (sync) {
          // Fix #2: fire-and-forget but catch rejections — an unhandled promise
          // rejection here would otherwise surface at the process level.
          const result = (sub.handler as EventHandler<BaseEvent>)(event);
          if (result instanceof Promise) {
            result.catch((err: unknown) => {
              console.error(
                `[EventBus] Async handler error on ${key.name ?? 'Event'} (priority=${sub.priority}):`,
                err,
              );
            });
          }
        } else {
          await (sub.handler as EventHandler<BaseEvent>)(event);
        }
      } catch (err) {
        console.error(
          `[EventBus] Handler error on ${key.name ?? 'Event'} (priority=${sub.priority}):`,
          err,
        );
        // Deliberately continue — error isolation is guaranteed
      }

      // Check for event replacement after each handler call
      if (event.replacement !== undefined) {
        const replacement = event.replacement;
        event.replacement = undefined; // prevent double-dispatch
        if (sync) {
          void this.dispatch(replacement, true);
        } else {
          await this.dispatch(replacement, false);
        }
        break; // original stops after replacement dispatched
      }
    }
  }
}

// ─── Utility: binary search insertion ─────────────────────────────────────────

/**
 * Insert a subscriber into a priority-sorted array using binary search.
 * This mirrors the graphcs EventDispatcher.insertSorted pattern.
 *
 * Items are ordered ascending by priority (lowest number fires first).
 * Ties maintain insertion order (stable: new item appended after existing
 * items of the same priority).
 *
 * Time complexity: O(log n) find + O(n) splice shift — acceptable since
 * subscriptions happen at startup, not in the hot dispatch path.
 */
function insertSorted<T extends { priority: number }>(
  list: T[],
  item: T,
): void {
  let lo = 0;
  let hi = list.length;

  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (list[mid].priority <= item.priority) {
      lo = mid + 1;
    } else {
      hi = mid;
    }
  }

  list.splice(lo, 0, item);
}

/**
 * Merge two priority-sorted arrays into a single sorted array.
 * Two-pointer O(n+m). Called once per emit, not once per handler.
 */
function mergeSorted<T extends { priority: number }>(a: T[], b: T[]): T[] {
  const result: T[] = [];
  let ai = 0;
  let bi = 0;

  while (ai < a.length && bi < b.length) {
    if (a[ai].priority <= b[bi].priority) {
      result.push(a[ai++]);
    } else {
      result.push(b[bi++]);
    }
  }

  while (ai < a.length) result.push(a[ai++]);
  while (bi < b.length) result.push(b[bi++]);

  return result;
}
