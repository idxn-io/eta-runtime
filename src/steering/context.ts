/**
 * src/steering/context.ts
 *
 * RuleContext — extracts mechanical signals from conversation messages.
 *
 * This is the shared contract between the engine and rules. Rules receive
 * a typed RuleContext, not a raw event. The constructor does the
 * event→context translation once; rules just read properties.
 *
 * Every field here must be mechanically observable — no inference required.
 */

export class RuleContext {
  /** Current hour (0-23) in local time. */
  readonly hour: number;

  /** Current minute of day (0-1439). */
  readonly minuteOfDay: number;

  /** Session key for source identification. */
  readonly sessionKey: string;

  /** Number of user-role messages in the conversation. */
  readonly userTurnCount: number;

  /** Number of assistant-role messages in the conversation. */
  readonly assistantTurnCount: number;

  /** Total message count across all roles. */
  readonly totalMessageCount: number;

  /** Messages since the last tool-role message. High = tool dropout. */
  readonly turnsSinceLastToolCall: number;

  /** Consecutive assistant messages at the end of history. High = monologue. */
  readonly consecutiveAssistantMessages: number;

  /** Whether this session is a group chat (Telegram negative chat ID). */
  readonly isGroupChat: boolean;

  /** Tool names from the last 10 messages. */
  readonly recentToolNames: string[];

  /** Whether any tool-role messages exist in the last 10 messages. */
  readonly hasToolsInLast10: boolean;

  constructor(
    messages: ReadonlyArray<{ role: string; content?: unknown; name?: string }>,
    sessionKey: string,
  ) {
    const now = new Date();
    this.hour = now.getHours();
    this.minuteOfDay = now.getHours() * 60 + now.getMinutes();
    this.sessionKey = sessionKey ?? '';
    this.totalMessageCount = messages.length;

    // Count by role
    this.userTurnCount = messages.filter((m) => m.role === 'user').length;
    this.assistantTurnCount = messages.filter((m) => m.role === 'assistant').length;

    // Turns since last tool call
    let turnsSinceTool = this.totalMessageCount;
    for (let i = messages.length - 1; i >= 0; i--) {
      if (messages[i].role === 'tool') {
        turnsSinceTool = messages.length - 1 - i;
        break;
      }
    }
    this.turnsSinceLastToolCall = turnsSinceTool;

    // Consecutive assistant messages at tail
    let consecutive = 0;
    for (let i = messages.length - 1; i >= 0; i--) {
      if (messages[i].role === 'assistant') consecutive++;
      else break;
    }
    this.consecutiveAssistantMessages = consecutive;

    // Tool presence in last 10 messages
    const recent = messages.slice(-10);
    this.hasToolsInLast10 = recent.some((m) => m.role === 'tool');
    this.recentToolNames = recent
      .filter((m) => m.role === 'tool' && m.name)
      .map((m) => m.name!);

    // Group chat detection (Telegram groups have negative chat IDs)
    this.isGroupChat = this.sessionKey.includes(':-');
  }
}
