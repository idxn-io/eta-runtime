/**
 * ContextPressureWarning — substrate rule.
 *
 * Fires when user turn count exceeds 40. Context window pressure
 * is real and mechanical — every token counts at this point.
 */

import { SteeringRule } from '../rule.js';
import { RulePriority, RuleCategory } from '../types.js';
import type { RuleContext } from '../context.js';

export class ContextPressureWarning extends SteeringRule {
  static readonly ruleName = 'context-pressure-warning';
  readonly category = RuleCategory.SUBSTRATE;
  readonly priority = RulePriority.NORMAL;
  readonly preamble =
    '[STEERING: context-pressure] Session is long. Be concise. ' +
    'Prioritize substance over elaboration. Every token counts.';

  evaluate(ctx: RuleContext): boolean {
    return ctx.userTurnCount > 40;
  }
}
