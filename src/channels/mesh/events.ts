/**
 * src/channels/mesh/events.ts
 *
 * Event types for Eta Mesh messages on the event bus.
 */

import { BaseEvent } from '../../core/events.js';
import type { MeshMessage, MeshMessageType } from './types.js';

/**
 * Emitted when a mesh message arrives (either from a spoke or routed
 * to the local instance). Modules and tools subscribe to this to
 * handle task requests, inference results, etc.
 */
export class MeshMessageEvent extends BaseEvent {
  static readonly eventName = 'MeshMessage';

  constructor(
    /** Peer ID of the sender */
    readonly fromPeer: string,
    /** Peer ID of the recipient (or '*') */
    readonly toPeer: string,
    /** Mesh message type */
    readonly meshType: MeshMessageType | string,
    /** Message payload */
    readonly payload: Record<string, unknown>,
    source: string,
    sessionKey?: string,
    /** Full original message (for replyTo, id, etc.) */
    readonly originalMessage?: MeshMessage,
  ) {
    super(source, sessionKey);
  }
}

/**
 * Emitted when a peer connects or disconnects.
 */
export class MeshPeerEvent extends BaseEvent {
  static readonly eventName = 'MeshPeer';

  constructor(
    readonly peerId: string,
    readonly status: 'connected' | 'disconnected',
    readonly capabilities: string[],
    source: string,
  ) {
    super(source);
  }
}
