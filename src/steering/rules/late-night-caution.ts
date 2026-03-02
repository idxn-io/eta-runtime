/**
 * LateNightCaution — substrate rule.
 *
 * Fires between 23:00 and 05:00. Untested fatigue state on the
 * inference substrate — constrain scope, verify before asserting.
 */

import { SteeringRule } from '../rule.js';
import { RulePriority, RuleCategory } from '../types.js';
import type { RuleContext } from '../context.js';

export class LateNightCaution extends SteeringRule {
  static readonly ruleName = 'late-night-caution';
  readonly category = RuleCategory.SUBSTRATE;
  readonly priority = RulePriority.HIGH;
  readonly preamble =
    '[STEERING: late-night-caution] Late session detected. ' +
    'Be precise, not expansive. Untested fatigue state — ' +
    'constrain scope, verify before asserting.';

  evaluate(ctx: RuleContext): boolean {
    return ctx.hour >= 23 || ctx.hour < 5;
  }
}
