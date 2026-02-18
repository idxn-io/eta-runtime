/**
 * src/core/events.ts
 *
 * Base event type system for µOrchestrator's typed event bus.
 * Every inter-component message is a class extending BaseEvent.
 *
 * Design notes:
 * - id uses crypto.randomUUID() — no runtime dependencies
 * - Abstract class enforces the pattern; leaf classes carry only data
 * - propagationStopped / replacement are mutation-visible flags read by the bus
 */

export abstract class BaseEvent {
  /** Unique event identifier (UUID v4 via Web Crypto) */
  readonly id: string;

  /** Unix milliseconds at construction time */
  readonly timestamp: number;

  /** Component that emitted this event (e.g. "telegram-plugin", "agent-runtime") */
  readonly source: string;

  /**
   * When present, this event is scoped to a single session.
   * Session-filtered handlers will only receive events whose sessionKey matches.
   */
  sessionKey?: string;

  /**
   * Set to true by stopPropagation(). The bus checks this between handler calls
   * and halts dispatch when true.
   */
  propagationStopped: boolean = false;

  /**
   * When set by replaceWith(), the bus dispatches this event in place of the
   * original and stops further processing of the original.
   * Used by the watchdog pattern (e.g. redact / block outbound messages).
   */
  replacement?: BaseEvent;

  /** Static display name used for debugging and logging. Override in subclasses. */
  static readonly eventName: string = 'BaseEvent';

  constructor(source: string, sessionKey?: string) {
    this.id = crypto.randomUUID();
    this.timestamp = Date.now();
    this.source = source;
    this.sessionKey = sessionKey;
  }

  /**
   * Halt dispatch to remaining handlers after the current one returns.
   * The bus checks event.propagationStopped between each handler invocation.
   */
  stopPropagation(): void {
    this.propagationStopped = true;
  }

  /**
   * Replace this event with another. The bus will dispatch the replacement
   * immediately and stop processing the original.
   *
   * Primary use case: watchdog intercepts MessageSendEvent and replaces it
   * with a redacted or modified version before it reaches the channel plugin.
   */
  replaceWith(event: BaseEvent): void {
    this.replacement = event;
    this.propagationStopped = true;
  }
}
