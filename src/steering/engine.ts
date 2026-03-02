/**
 * src/steering/engine.ts
 *
 * SteeringEngine — composes rules, evaluates against context, produces preambles.
 * SteeringEngineBuilder — callback-builder with class-ref deduplication.
 *
 * Created via SteeringEngine.create() with a callback-builder pattern.
 * The engine owns the rules. Validation happens at construction time.
 */

import { SteeringRule } from './rule.js';
import type { RuleContext } from './context.js';
import type { RuleCategory } from './types.js';

export class SteeringEngine {
  readonly id: string;
  private readonly rules: SteeringRule[];
  private readonly ruleMap: Map<Function, SteeringRule>;
  private _totalEvaluations: number = 0;

  /** Use SteeringEngine.create() — constructor is for the builder only. */
  constructor(id: string, rules: SteeringRule[]) {
    this.id = id;
    this.rules = rules;
    this.ruleMap = new Map();
    for (const rule of rules) {
      this.ruleMap.set(rule.constructor, rule);
    }
  }

  get totalEvaluations(): number {
    return this._totalEvaluations;
  }

  /**
   * Evaluate all enabled rules against context.
   * Returns preambles for fired rules, sorted by priority (lower = first).
   */
  evaluate(ctx: RuleContext): string[] {
    this._totalEvaluations++;
    const fired: Array<{ priority: number; preamble: string }> = [];

    for (const rule of this.rules) {
      if (!rule.enabled) continue;
      try {
        if (rule.evaluate(ctx)) {
          rule.recordFire();
          fired.push({ priority: rule.priority, preamble: rule.preamble });
        }
      } catch (err) {
        const name = (rule.constructor as typeof SteeringRule).ruleName;
        console.error(`[steering] Rule ${name} threw:`, err);
      }
    }

    // Sort by priority — lower number = more important = first in preamble
    fired.sort((a, b) => a.priority - b.priority);
    return fired.map((f) => f.preamble);
  }

  /** Get stats for all rules — used by the steering_stats tool. */
  stats(): Array<{
    name: string;
    category: RuleCategory;
    enabled: boolean;
    fireCount: number;
    fireRate: string;
  }> {
    return this.rules.map((r) => ({
      name: (r.constructor as typeof SteeringRule).ruleName,
      category: r.category,
      enabled: r.enabled,
      fireCount: r.fireCount,
      fireRate:
        this._totalEvaluations > 0
          ? ((r.fireCount / this._totalEvaluations) * 100).toFixed(1) + '%'
          : '0%',
    }));
  }

  /** Find a rule by its class reference. */
  getRule<T extends SteeringRule>(cls: new () => T): T | undefined {
    return this.ruleMap.get(cls) as T | undefined;
  }

  /** Find a rule by its static ruleName (for tool boundary — string lookups). */
  getRuleByName(name: string): SteeringRule | undefined {
    return this.rules.find(
      (r) => (r.constructor as typeof SteeringRule).ruleName === name,
    );
  }

  /** Disable a rule by class reference. */
  disableRule(cls: new () => SteeringRule): boolean {
    const rule = this.ruleMap.get(cls);
    if (rule) {
      rule.disable();
      return true;
    }
    return false;
  }

  /** Enable a rule by class reference. */
  enableRule(cls: new () => SteeringRule): boolean {
    const rule = this.ruleMap.get(cls);
    if (rule) {
      rule.enable();
      return true;
    }
    return false;
  }

  /**
   * Create an engine via callback-builder.
   *
   * ```typescript
   * const engine = SteeringEngine.create('my-engine', b => b
   *   .rule(LateNightCaution)
   *   .rule(ToolRoutingGuard)
   * );
   * ```
   */
  static create(
    id: string,
    configure: (b: SteeringEngineBuilder) => SteeringEngineBuilder,
  ): SteeringEngine {
    const builder = new SteeringEngineBuilder();
    configure(builder);
    return builder.build(id);
  }
}

/**
 * Builder for SteeringEngine. Validates:
 * - No duplicate rule classes
 * - At least one rule
 */
export class SteeringEngineBuilder {
  private readonly _rules: SteeringRule[] = [];
  private readonly _seen = new Set<Function>();

  /** Add a rule by its class. The builder instantiates it. */
  rule<T extends SteeringRule>(RuleClass: new () => T): this {
    if (this._seen.has(RuleClass)) {
      const name = (RuleClass as unknown as typeof SteeringRule).ruleName;
      throw new Error(`Duplicate rule class: ${name}`);
    }
    this._seen.add(RuleClass);
    this._rules.push(new RuleClass());
    return this;
  }

  /** Build the engine. Throws if no rules registered. */
  build(engineId: string): SteeringEngine {
    if (this._rules.length === 0) {
      throw new Error(`SteeringEngine '${engineId}' has no rules`);
    }
    return new SteeringEngine(engineId, this._rules);
  }
}
