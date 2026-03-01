/**
 * src/channels/types.ts
 *
 * Shared interface definitions for Eta channel plugins.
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

// ─── Proactive Channel Actions ────────────────────────────────────────────────

/**
 * Options for sending a message proactively.
 */
export interface SendOptions {
  /** Reply to this message ID */
  replyTo?: string;
  /** Send silently (no notification) */
  silent?: boolean;
  /** Parse mode for formatting */
  parseMode?: 'markdown' | 'html' | 'plain';
  /** Inline keyboard buttons */
  buttons?: Array<Array<{ text: string; callbackData?: string; url?: string }>>;
}

/**
 * Result of a successful proactive send.
 */
export interface SendResult {
  messageId: string;
  chatId: string;
  timestamp: number;
}

/**
 * Interface for proactive channel actions — sending, reacting, replying, etc.
 *
 * Implemented by channel plugins that support outbound-initiated messaging.
 * The message tool calls into this interface rather than importing channel
 * code directly, preserving the tools ← channels dependency rule.
 */
export interface ChannelActions {
  /** Send a message to a specific target (chat/user/channel) */
  send(target: string, content: string, options?: SendOptions): Promise<SendResult>;
  /** React to a message with an emoji */
  react?(messageId: string, chatId: string, emoji: string): Promise<void>;
  /** Reply to a specific message */
  reply?(messageId: string, chatId: string, content: string): Promise<void>;
  /** Delete a message */
  delete?(messageId: string, chatId: string): Promise<void>;
  /** Edit a sent message */
  edit?(messageId: string, chatId: string, content: string): Promise<void>;
  /** Send a file (audio, image, document) to a chat */
  sendFile?(target: string, filePath: string, options?: SendFileOptions): Promise<SendResult>;
}

/**
 * Options for sending a file proactively.
 */
export interface SendFileOptions {
  /** File type hint — determines how Telegram renders it */
  type?: 'voice' | 'audio' | 'document' | 'photo';
  /** Caption text */
  caption?: string;
  /** Duration in seconds (for audio/voice) */
  duration?: number;
  /** Send silently */
  silent?: boolean;
  /** Reply to this message ID */
  replyTo?: string;
}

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

  /**
   * Optional proactive actions interface.
   * Plugins that support outbound-initiated messaging implement this.
   * Returns null if the plugin has not started yet or does not support proactive actions.
   */
  readonly actions?: ChannelActions | null;
}
