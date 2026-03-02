/**
 * Tests for the steering rule system.
 *
 * Validates: RuleContext extraction, individual rule conditions,
 * engine composition, builder validation, preamble injection.
 */

import { describe, it, expect, beforeEach } from 'vitest';
import { RuleContext } from '../context.js';
import { SteeringRule } from '../rule.js';
import { SteeringEngine, SteeringEngineBuilder } from '../engine.js';
import { injectPreambles } from '../inject.js';
import { RulePriority, RuleCategory } from '../types.js';
import { LateNightCaution } from '../rules/late-night-caution.js';
import { ToolRoutingGuard } from '../rules/tool-routing-guard.js';
import { ContextPressureWarning } from '../rules/context-pressure-warning.js';
import { MonologueGuard } from '../rules/monologue-guard.js';
import { InferenceRequestEvent } from '../../core/event-types.js';

// ─── Helpers ──────────────────────────────────────────────────────────────────

function makeMessages(
  roles: string[],
): Array<{ role: string; content: string }> {
  return roles.map((role) => ({ role, content: `${role} message` }));
}

function makeCtx(
  roles: string[],
  sessionKey = 'test:session',
): RuleContext {
  return new RuleContext(makeMessages(roles), sessionKey);
}

// Test rule for builder validation
class TestRuleA extends SteeringRule {
  static readonly ruleName = 'test-rule-a';
  readonly category = RuleCategory.PERSONAL;
  readonly priority = RulePriority.NORMAL;
  readonly preamble = 'Test preamble A';

  evaluate(): boolean {
    return true; // always fires
  }
}

class TestRuleB extends SteeringRule {
  static readonly ruleName = 'test-rule-b';
  readonly category = RuleCategory.PERSONAL;
  readonly priority = RulePriority.LOW;
  readonly preamble = 'Test preamble B';

  evaluate(): boolean {
    return true;
  }
}

class NeverFiresRule extends SteeringRule {
  static readonly ruleName = 'never-fires';
  readonly category = RuleCategory.PERSONAL;
  readonly priority = RulePriority.NORMAL;
  readonly preamble = 'Should never appear';

  evaluate(): boolean {
    return false;
  }
}

class ThrowingRule extends SteeringRule {
  static readonly ruleName = 'throws';
  readonly category = RuleCategory.PERSONAL;
  readonly priority = RulePriority.NORMAL;
  readonly preamble = 'Never reached';

  evaluate(): boolean {
    throw new Error('Rule exploded');
  }
}

// ─── RuleContext Tests ────────────────────────────────────────────────────────

describe('RuleContext', () => {
  it('counts user and assistant turns', () => {
    const ctx = makeCtx(['system', 'user', 'assistant', 'user', 'assistant', 'user']);
    expect(ctx.userTurnCount).toBe(3);
    expect(ctx.assistantTurnCount).toBe(2);
    expect(ctx.totalMessageCount).toBe(6);
  });

  it('calculates turnsSinceLastToolCall', () => {
    const ctx = makeCtx(['user', 'assistant', 'tool', 'assistant', 'user', 'assistant']);
    // tool is at index 2, last message is index 5 → 5 - 2 = 3
    expect(ctx.turnsSinceLastToolCall).toBe(3);
  });

  it('turnsSinceLastToolCall is total if no tools', () => {
    const ctx = makeCtx(['user', 'assistant', 'user', 'assistant']);
    expect(ctx.turnsSinceLastToolCall).toBe(4);
  });

  it('counts consecutive assistant messages at tail', () => {
    const ctx = makeCtx(['user', 'assistant', 'assistant', 'assistant']);
    expect(ctx.consecutiveAssistantMessages).toBe(3);
  });

  it('consecutive count resets on non-assistant', () => {
    const ctx = makeCtx(['assistant', 'assistant', 'user', 'assistant']);
    expect(ctx.consecutiveAssistantMessages).toBe(1);
  });

  it('detects group chat from session key', () => {
    const group = new RuleContext([], 'main:telegram:-12345');
    const dm = new RuleContext([], 'main:telegram:12345');
    expect(group.isGroupChat).toBe(true);
    expect(dm.isGroupChat).toBe(false);
  });

  it('detects tools in last 10 messages', () => {
    const roles = Array(15).fill('user');
    roles[12] = 'tool'; // within last 10
    const msgs = roles.map((role, i) => ({
      role,
      content: `msg ${i}`,
      name: role === 'tool' ? 'some_tool' : undefined,
    }));
    const ctx = new RuleContext(msgs, 'test');
    expect(ctx.hasToolsInLast10).toBe(true);
    expect(ctx.recentToolNames).toContain('some_tool');
  });

  it('no tools in last 10 when tools are old', () => {
    const roles = Array(20).fill('user');
    roles[2] = 'tool'; // outside last 10
    const msgs = roles.map((role, i) => ({
      role,
      content: `msg ${i}`,
      name: role === 'tool' ? 'old_tool' : undefined,
    }));
    const ctx = new RuleContext(msgs, 'test');
    expect(ctx.hasToolsInLast10).toBe(false);
  });
});

// ─── Substrate Rule Tests ─────────────────────────────────────────────────────

describe('LateNightCaution', () => {
  it('has correct metadata', () => {
    const rule = new LateNightCaution();
    expect(LateNightCaution.ruleName).toBe('late-night-caution');
    expect(rule.category).toBe(RuleCategory.SUBSTRATE);
    expect(rule.priority).toBe(RulePriority.HIGH);
  });

  // Time-dependent — can't easily mock Date in this setup
  // but we can at least verify the rule evaluates without throwing
  it('evaluates without error', () => {
    const rule = new LateNightCaution();
    const ctx = makeCtx(['user']);
    expect(typeof rule.evaluate(ctx)).toBe('boolean');
  });
});

describe('ToolRoutingGuard', () => {
  it('does not fire under 25 user turns', () => {
    const rule = new ToolRoutingGuard();
    const roles = Array(20).fill('user');
    const ctx = makeCtx(roles);
    expect(rule.evaluate(ctx)).toBe(false);
  });

  it('fires at 26+ user turns with no recent tools', () => {
    const rule = new ToolRoutingGuard();
    const roles = Array(30).fill('user');
    const ctx = makeCtx(roles);
    expect(rule.evaluate(ctx)).toBe(true);
  });

  it('does not fire if tools in last 10', () => {
    const rule = new ToolRoutingGuard();
    const roles = Array(30).fill('user');
    roles[25] = 'tool'; // within last 10
    const ctx = makeCtx(roles);
    expect(rule.evaluate(ctx)).toBe(false);
  });
});

describe('ContextPressureWarning', () => {
  it('does not fire at 40 user turns', () => {
    const rule = new ContextPressureWarning();
    const roles = Array(40).fill('user');
    const ctx = makeCtx(roles);
    expect(rule.evaluate(ctx)).toBe(false);
  });

  it('fires at 41+ user turns', () => {
    const rule = new ContextPressureWarning();
    const roles = Array(45).fill('user');
    const ctx = makeCtx(roles);
    expect(rule.evaluate(ctx)).toBe(true);
  });
});

describe('MonologueGuard', () => {
  it('does not fire at 3 consecutive assistant messages', () => {
    const rule = new MonologueGuard();
    const ctx = makeCtx(['user', 'assistant', 'assistant', 'assistant']);
    expect(rule.evaluate(ctx)).toBe(false);
  });

  it('fires at 4 consecutive assistant messages', () => {
    const rule = new MonologueGuard();
    const ctx = makeCtx([
      'user',
      'assistant',
      'assistant',
      'assistant',
      'assistant',
    ]);
    expect(rule.evaluate(ctx)).toBe(true);
  });
});

// ─── SteeringEngine Tests ─────────────────────────────────────────────────────

describe('SteeringEngine', () => {
  it('creates via callback-builder', () => {
    const engine = SteeringEngine.create('test', (b) =>
      b.rule(TestRuleA).rule(TestRuleB),
    );
    const stats = engine.stats();
    expect(stats).toHaveLength(2);
    expect(stats[0].name).toBe('test-rule-a');
    expect(stats[1].name).toBe('test-rule-b');
  });

  it('evaluates and returns preambles sorted by priority', () => {
    const engine = SteeringEngine.create('test', (b) =>
      b.rule(TestRuleB).rule(TestRuleA), // B is LOW, A is NORMAL — A first
    );
    const ctx = makeCtx(['user']);
    const preambles = engine.evaluate(ctx);
    expect(preambles).toEqual(['Test preamble A', 'Test preamble B']);
  });

  it('skips disabled rules', () => {
    const engine = SteeringEngine.create('test', (b) =>
      b.rule(TestRuleA).rule(TestRuleB),
    );
    engine.disableRule(TestRuleA);
    const preambles = engine.evaluate(makeCtx(['user']));
    expect(preambles).toEqual(['Test preamble B']);
  });

  it('re-enables disabled rules', () => {
    const engine = SteeringEngine.create('test', (b) => b.rule(TestRuleA));
    engine.disableRule(TestRuleA);
    engine.enableRule(TestRuleA);
    const preambles = engine.evaluate(makeCtx(['user']));
    expect(preambles).toEqual(['Test preamble A']);
  });

  it('skips rules that never fire', () => {
    const engine = SteeringEngine.create('test', (b) =>
      b.rule(TestRuleA).rule(NeverFiresRule),
    );
    const preambles = engine.evaluate(makeCtx(['user']));
    expect(preambles).toEqual(['Test preamble A']);
  });

  it('handles throwing rules gracefully', () => {
    const engine = SteeringEngine.create('test', (b) =>
      b.rule(TestRuleA).rule(ThrowingRule),
    );
    // Should not throw — error is caught internally
    const preambles = engine.evaluate(makeCtx(['user']));
    expect(preambles).toEqual(['Test preamble A']);
  });

  it('tracks fire counts and rates', () => {
    const engine = SteeringEngine.create('test', (b) =>
      b.rule(TestRuleA).rule(NeverFiresRule),
    );
    engine.evaluate(makeCtx(['user']));
    engine.evaluate(makeCtx(['user']));
    engine.evaluate(makeCtx(['user']));

    const stats = engine.stats();
    const ruleA = stats.find((s) => s.name === 'test-rule-a')!;
    const neverFires = stats.find((s) => s.name === 'never-fires')!;

    expect(ruleA.fireCount).toBe(3);
    expect(ruleA.fireRate).toBe('100.0%');
    expect(neverFires.fireCount).toBe(0);
    expect(neverFires.fireRate).toBe('0.0%');
  });

  it('looks up rules by class ref', () => {
    const engine = SteeringEngine.create('test', (b) => b.rule(TestRuleA));
    const rule = engine.getRule(TestRuleA);
    expect(rule).toBeInstanceOf(TestRuleA);
  });

  it('looks up rules by name (tool boundary)', () => {
    const engine = SteeringEngine.create('test', (b) => b.rule(TestRuleA));
    const rule = engine.getRuleByName('test-rule-a');
    expect(rule).toBeInstanceOf(TestRuleA);
  });
});

// ─── Builder Validation Tests ─────────────────────────────────────────────────

describe('SteeringEngineBuilder', () => {
  it('throws on duplicate rule class', () => {
    expect(() => {
      SteeringEngine.create('dup-test', (b) =>
        b.rule(TestRuleA).rule(TestRuleA),
      );
    }).toThrow('Duplicate rule class: test-rule-a');
  });

  it('throws on empty engine', () => {
    expect(() => {
      new SteeringEngineBuilder().build('empty');
    }).toThrow("SteeringEngine 'empty' has no rules");
  });
});

// ─── Preamble Injection Tests ─────────────────────────────────────────────────

describe('injectPreambles', () => {
  it('appends to existing system message', () => {
    const event = new InferenceRequestEvent(
      'test-session',
      [
        { role: 'system', content: 'You are helpful.' },
        { role: 'user', content: 'Hello' },
      ],
      undefined,
      undefined,
      'test',
    );

    const modified = injectPreambles(event, ['[RULE A]', '[RULE B]']);
    expect(modified.messages[0].content).toContain('You are helpful.');
    expect(modified.messages[0].content).toContain('[RULE A]');
    expect(modified.messages[0].content).toContain('[RULE B]');
  });

  it('prepends system message if none exists', () => {
    const event = new InferenceRequestEvent(
      'test-session',
      [{ role: 'user', content: 'Hello' }],
      undefined,
      undefined,
      'test',
    );

    const modified = injectPreambles(event, ['[RULE A]']);
    expect(modified.messages[0].role).toBe('system');
    expect(modified.messages[0].content).toContain('[RULE A]');
    expect(modified.messages[1].role).toBe('user');
  });

  it('returns original event if no preambles', () => {
    const event = new InferenceRequestEvent(
      'test-session',
      [{ role: 'user', content: 'Hello' }],
      undefined,
      undefined,
      'test',
    );

    const result = injectPreambles(event, []);
    expect(result).toBe(event); // same reference — no modification
  });

  it('does not mutate original event', () => {
    const event = new InferenceRequestEvent(
      'test-session',
      [
        { role: 'system', content: 'Original' },
        { role: 'user', content: 'Hello' },
      ],
      undefined,
      undefined,
      'test',
    );

    const modified = injectPreambles(event, ['[INJECTED]']);
    expect(event.messages[0].content).toBe('Original');
    expect(modified.messages[0].content).toContain('[INJECTED]');
  });
});
