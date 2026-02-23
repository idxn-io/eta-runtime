/**
 * src/skills/index.ts
 *
 * Public API for the skills system.
 */

export { SkillLoader } from './loader.js';
export type { SkillContextEntry } from './loader.js';
export { createSkillTools } from './tools.js';
export { regexScan, llmReview, fullReview } from './reviewer.js';
export type { RegexScanResult, FullReviewResult } from './reviewer.js';
export type {
  SkillManifest,
  SkillType,
  SkillAutoLoad,
  SkillPermissions,
  SkillToolDefinition,
  SkillReview,
  ReviewRisk,
  InstalledSkill,
  SkillStatus,
  SkillsRegistry,
} from './types.js';
