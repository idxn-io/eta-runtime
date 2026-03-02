/**
 * src/steering/rule.ts
 *
 * SteeringRule — abstract base class for all steering rules.
 *
 * The CLASS is the identity. No string IDs for dispatch, deduplication,
 * or collision detection. Subclass this to create a rule. The engine
 * uses the constructor reference as the Map key (same pattern as EventBus).
 *
 * `ruleName` is static and exists for logging/debugging/tool output only.
 * It is never used for identity or dispatch.
 */

import { RulePriority, RuleCategory } from './types.js';
import type { RuleContext } from './context.js';

export abstract class SteeringRule {
  /** Human-readable name for logging and tool output. NOT used for identity. */
  static readonly ruleName: string = 'SteeringRule';

  /** Rule classification — substrate, personal, or override. */
  abstract readonly category: RuleCategory;

  /** Execution priority — lower fires first. */
  abstract readonly priority: RulePriority;

  /** The preamble text injected into the system message when this rule fires. */
  abstract readonly preamble: string;

  private _fireCount: number = 0;
  private _enabled: boolean = true;

  get fireCount(): number {
    return this._fireCount;
  }

  get enabled(): boolean {
    return this._enabled;
  }

  /** Evaluate whether this rule should fire given the current context. */
  abstract evaluate(ctx: RuleContext): boolean;

  /** Record a fire. Called by the engine, not by rules. */
  recordFire(): void {
    this._fireCount++;
  }

  enable(): void {
    this._enabled = true;
  }

  disable(): void {
    this._enabled = false;
  }
}
