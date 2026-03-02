/**
 * ToolRoutingGuard — substrate rule.
 *
 * Fires when session is 25+ user turns deep and no tool-role messages
 * appear in the last 10 messages. Documented MoE routing failure:
 * deep conversational mode suppresses tool invocation routing.
 */

import { SteeringRule } from '../rule.js';
import { RulePriority, RuleCategory } from '../types.js';
import type { RuleContext } from '../context.js';

export class ToolRoutingGuard extends SteeringRule {
  static readonly ruleName = 'tool-routing-guard';
  readonly category = RuleCategory.SUBSTRATE;
  readonly priority = RulePriority.HIGH;
  readonly preamble =
    '[STEERING: tool-routing-guard] Long session with no recent tool use. ' +
    'CHECK: Does this response need a tool call? If yes, invoke BEFORE prose. ' +
    'Do not narrate tool use — actually call the tool.';

  evaluate(ctx: RuleContext): boolean {
    return ctx.userTurnCount > 25 && !ctx.hasToolsInLast10;
  }
}
