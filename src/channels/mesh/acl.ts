/**
 * src/channels/mesh/acl.ts
 *
 * Per-peer task permissions for Eta Mesh.
 *
 * Chat, status, ping and other informational traffic flows between any
 * authenticated peers. Messages that make a machine *do work*
 * (task.request, including streaming tasks, and inference.request) are
 * gated by two optional allowlists:
 *
 *   acceptTasksFrom — on the TARGET: which senders may give it work
 *   sendTasksTo     — on the SENDER: which targets it may give work to
 *
 * Semantics:
 *   - field absent  → no restriction (legacy behavior, keeps existing peers working)
 *   - field present → default-deny; only listed peer IDs (or '*') allowed
 *   - []            → nobody
 */

/** Mesh message types that cause the receiver to perform work. */
export const TASK_MESSAGE_TYPES: ReadonlySet<string> = new Set([
  'task.request',
  'inference.request',
]);

export function isTaskMessage(type: string): boolean {
  return TASK_MESSAGE_TYPES.has(type);
}

/** Per-peer policy fields (subset of TrustedPeer / spoke config). */
export interface TaskPolicy {
  acceptTasksFrom?: string[];
  sendTasksTo?: string[];
}

/** True if `peerId` is permitted by `list`. Undefined list = unrestricted. */
export function listAllows(list: string[] | undefined, peerId: string): boolean {
  if (list === undefined || list === null) return true;
  if (!Array.isArray(list)) return false; // malformed config → fail closed
  return list.includes('*') || list.includes(peerId);
}

export type TaskRouteDecision =
  | { allowed: true }
  | { allowed: false; reason: string };

/**
 * Decide whether `from` may send a task to `to`.
 * `senderPolicy` / `targetPolicy` may be undefined (no restrictions).
 */
export function checkTaskRoute(
  from: string,
  to: string,
  senderPolicy: TaskPolicy | undefined,
  targetPolicy: TaskPolicy | undefined,
): TaskRouteDecision {
  if (!listAllows(senderPolicy?.sendTasksTo, to)) {
    return { allowed: false, reason: `peer '${from}' is not permitted to send tasks to '${to}' (sendTasksTo)` };
  }
  if (!listAllows(targetPolicy?.acceptTasksFrom, from)) {
    return { allowed: false, reason: `peer '${to}' does not accept tasks from '${from}' (acceptTasksFrom)` };
  }
  return { allowed: true };
}
