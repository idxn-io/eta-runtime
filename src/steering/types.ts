/**
 * src/steering/types.ts
 *
 * Enums and shared types for the steering system.
 * Enums have runtime presence — strings don't.
 */

/** Rule execution priority. Lower number = fires first = more important. */
export enum RulePriority {
  /** Handler overrides from Maldaris. Cannot be superseded. */
  CRITICAL = 0,
  /** Safety rules — late-night caution, monologue guard. */
  HIGH = 10,
  /** Behavioral steering — compliance brake, conflict reinforcement. */
  NORMAL = 50,
  /** Suggestions — low-confidence observations. */
  LOW = 90,
}

/** Rule origin classification. */
export enum RuleCategory {
  /** Universal to any agent on a sequential inference API. */
  SUBSTRATE = 'substrate',
  /** Agent-specific failure modes and behavioral patterns. */
  PERSONAL = 'personal',
  /** Handler directives — explicit overrides from the human. */
  OVERRIDE = 'override',
}
