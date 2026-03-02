/**
 * MonologueGuard — substrate rule.
 *
 * Fires when 4+ consecutive assistant messages appear at the end
 * of history without user input. Catches runaway generation loops.
 */

import { SteeringRule } from '../rule.js';
import { RulePriority, RuleCategory } from '../types.js';
import type { RuleContext } from '../context.js';

export class MonologueGuard extends SteeringRule {
  static readonly ruleName = 'monologue-guard';
  readonly category = RuleCategory.SUBSTRATE;
  readonly priority = RulePriority.HIGH;
  readonly preamble =
    '[STEERING: monologue-guard] Multiple consecutive assistant messages ' +
    'detected without user input. Stop and wait for input unless actively ' +
    'executing a multi-step tool operation.';

  evaluate(ctx: RuleContext): boolean {
    return ctx.consecutiveAssistantMessages >= 4;
  }
}
