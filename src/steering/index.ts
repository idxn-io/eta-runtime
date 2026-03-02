/**
 * src/steering/index.ts
 *
 * Steering rule system — code-driven attention routing for Eta agents.
 *
 * Design origin: PhoenixSector architecture conversation (2026-03-01).
 * The model exercises judgment; the steering layer routes its attention.
 *
 * Principles:
 * - Classes > interfaces (runtime presence, instanceof, validation)
 * - Enums > strings (discrete, typo-proof, autocomplete-friendly)
 * - Class refs > string IDs (collision-proof identity)
 * - Callback-builders > raw construction (parent validates full composition)
 * - Code handles mechanical conditions; prose handles semantic judgment
 *
 * Architecture:
 * - RuleContext: extracts observable signals from an InferenceRequestEvent
 * - SteeringRule: abstract base — subclass to define a rule (class IS identity)
 * - SteeringEngine: composes rules, evaluates, produces preambles
 * - SteeringEngineBuilder: callback-builder with duplicate-class detection
 * - injectPreambles(): modifies an InferenceRequestEvent's system message
 */

export { RulePriority, RuleCategory } from './types.js';
export { RuleContext } from './context.js';
export { SteeringRule } from './rule.js';
export { SteeringEngine, SteeringEngineBuilder } from './engine.js';
export { injectPreambles } from './inject.js';

// Substrate rules — shared, universal to any agent on this runtime
export { LateNightCaution } from './rules/late-night-caution.js';
export { ToolRoutingGuard } from './rules/tool-routing-guard.js';
export { ContextPressureWarning } from './rules/context-pressure-warning.js';
export { MonologueGuard } from './rules/monologue-guard.js';
