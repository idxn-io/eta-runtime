/**
 * src/core/state-flags.ts
 *
 * Bitflag dirty-tracking system for µOrchestrator.
 *
 * Mirrors the graphcs DirtyFlag pattern: each subsystem declares which flags
 * it cares about; the scheduler only invokes systems when their relevant flags
 * are set. This eliminates wasted cycles when nothing relevant has changed.
 *
 * Usage:
 *   let flags = StateChangeFlag.NONE;
 *   flags = markDirty(flags, StateChangeFlag.SESSION | StateChangeFlag.MEMORY);
 *   if (isDirty(flags, StateChangeFlag.SESSION)) { ... }
 *   flags = clearDirty(flags, StateChangeFlag.SESSION);
 */

// ─── Enum ─────────────────────────────────────────────────────────────────────

export enum StateChangeFlag {
  /** No state changed */
  NONE      = 0,

  /** Session history changed (new message, tool call, etc.) */
  SESSION   = 1 << 0,

  /** Memory files changed (new index entries, recall results, etc.) */
  MEMORY    = 1 << 1,

  /** Tool registry changed (tools added, removed, or updated) */
  TOOLS     = 1 << 2,

  /** Channel binding changed (plugin registered, deregistered, or reconfigured) */
  CHANNEL   = 1 << 3,

  /** Agent config changed (model, persona, prompt, etc.) */
  CONFIG    = 1 << 4,

  /** Self-modification applied (AGENTS.md, TOOLS.md, etc. written) */
  SELF_MOD  = 1 << 5,

  /** Inference in progress or just completed */
  INFERENCE = 1 << 6,

  /** Match any flag (useful as a wildcard subscription mask) */
  ALL       = 0xFFFF,
}

// ─── Helper Functions ─────────────────────────────────────────────────────────

/**
 * Test whether any of the given flags are set in the current state.
 *
 * @param current  - The current flag set
 * @param flags    - One or more flags to test (bitwise OR them together)
 * @returns true if ANY of the given flags are present in current
 *
 * @example
 *   isDirty(current, StateChangeFlag.SESSION | StateChangeFlag.MEMORY)
 *   // → true if session OR memory is dirty
 */
export function isDirty(current: StateChangeFlag, flags: StateChangeFlag): boolean {
  return (current & flags) !== 0;
}

/**
 * Mark one or more flags as dirty.
 *
 * @param current  - The current flag set
 * @param flags    - Flags to set
 * @returns New flag set with the given flags added
 *
 * @example
 *   flags = markDirty(flags, StateChangeFlag.SESSION);
 */
export function markDirty(
  current: StateChangeFlag,
  flags: StateChangeFlag,
): StateChangeFlag {
  return (current | flags) as StateChangeFlag;
}

/**
 * Clear one or more dirty flags.
 *
 * @param current  - The current flag set
 * @param flags    - Flags to clear
 * @returns New flag set with the given flags removed
 *
 * @example
 *   flags = clearDirty(flags, StateChangeFlag.SESSION);
 */
export function clearDirty(
  current: StateChangeFlag,
  flags: StateChangeFlag,
): StateChangeFlag {
  return (current & ~flags) as StateChangeFlag;
}
