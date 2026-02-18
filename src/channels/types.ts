/**
 * src/channels/types.ts
 *
 * Shared interface definitions for µOrchestrator channel plugins.
 *
 * All channel plugins (browser, telegram, shortwave, …) implement ChannelPlugin.
 * The plugin is responsible for:
 *   - Bridging an external platform ↔ the internal event bus
 *   - Emitting MessageReceivedEvent when an inbound message arrives
 *   - Handling MessageSendEvent (and InferenceChunkEvent for streaming) to push
 *     responses back to the platform
 *
 * Channel plugins must NOT import from providers/, sessions/, or tools/.
 * They talk exclusively through the event bus.
 */

import type { EventBus } from '../core/event-bus.js';
import type { MessageSendEvent } from '../core/event-types.js';

// ─── Capabilities ─────────────────────────────────────────────────────────────

/**
 * Describes what a channel supports.
 * Consumed by the agent runtime to decide how to format responses.
 */
export interface ChannelCapabilities {
  /** Whether the platform supports emoji reactions on messages */
  reactions: boolean;

  /** Whether inline action buttons are supported (e.g. Telegram inline keyboards) */
  inlineButtons: boolean;

  /**
   * Whether incremental streaming output can be delivered.
   * When true the plugin handles InferenceChunkEvent and updates the
   * in-progress message rather than waiting for the full response.
   */
  streaming: boolean;

  /**
   * MIME type prefixes the channel can accept as attachments.
   * Empty array means text-only.
   * e.g. ["audio", "image", "document"]
   */
  mediaTypes: string[];

  /** Formatting dialect the platform renders natively */
  formatting: 'html' | 'markdown' | 'plain';
}

// ─── ChannelPlugin ────────────────────────────────────────────────────────────

/**
 * Shared interface implemented by every channel plugin.
 *
 * Lifecycle:
 *   start(bus) → plugin wires up its event bus subscriptions and starts its
 *                underlying transport (HTTP server, long-poll, webhook listener…)
 *   stop()     → plugin unsubscribes, closes connections, releases resources
 *
 * Message flow:
 *   inbound  → plugin emits MessageReceivedEvent on the bus
 *   outbound → bus emits MessageSendEvent; plugin's handleSend delivers it
 */
export interface ChannelPlugin {
  /** Stable identifier for this channel (e.g. "browser", "telegram", "shortwave") */
  readonly id: string;

  /**
   * Start the plugin.
   * Subscribe to relevant events on `bus` and bring the transport online.
   * Must resolve before the plugin is considered ready.
   */
  start(bus: EventBus): Promise<void>;

  /**
   * Stop the plugin gracefully.
   * Unsubscribe from the bus, close connections, flush pending state.
   */
  stop(): Promise<void>;

  /**
   * Deliver an outbound message to the external platform.
   * Called by the plugin's own MessageSendEvent handler — not invoked directly
   * by the agent runtime.
   *
   * Implementations should check `event.channel === this.id` (or undefined for
   * broadcast) before acting; the bus doesn't filter by channel automatically.
   */
  handleSend(event: MessageSendEvent): Promise<void>;

  /** Return this channel's capability profile */
  capabilities(): ChannelCapabilities;
}
