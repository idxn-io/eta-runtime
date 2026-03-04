/**
 * src/runtime/timestamp.ts
 *
 * Message timestamping utility for temporal context.
 *
 * Prepends a human-readable timestamp to user message content so the model
 * can track when messages were sent. This survives compaction (timestamps
 * are part of the message text) and gives the model temporal anchors even
 * in long-lived sessions spanning multiple days.
 *
 * Format: [YYYY-MM-DD HH:MM TZ] content
 * Example: [2026-03-04 08:15 EST] Hey, check this out
 *
 * Only applied to user-role messages from external channels. System messages,
 * tool results, and assistant messages are not timestamped.
 */

/**
 * Prepend a human-readable timestamp to message content.
 *
 * @param content  The original message content (string or ContentPart[])
 * @param timezone IANA timezone string (e.g. 'America/New_York'). Defaults to UTC.
 * @returns        Content with timestamp prefix
 */
export function timestampMessage(
  content: string | import('../core/event-types.js').ContentPart[],
  timezone: string = 'America/New_York',
): string | import('../core/event-types.js').ContentPart[] {
  const stamp = formatTimestamp(timezone);

  if (typeof content === 'string') {
    return `${stamp} ${content}`;
  }

  // ContentPart[] (multi-modal) — prepend to the first text part,
  // or insert a text part at the beginning if none exists
  const parts = [...content];
  const firstTextIdx = parts.findIndex((p) => p.type === 'text');

  if (firstTextIdx >= 0) {
    const textPart = parts[firstTextIdx]!;
    if (textPart.type === 'text') {
      parts[firstTextIdx] = {
        ...textPart,
        text: `${stamp} ${textPart.text}`,
      };
    }
  } else {
    // No text part — insert one at the beginning
    parts.unshift({ type: 'text' as const, text: stamp });
  }

  return parts;
}

/**
 * Format the current time as a compact timestamp string.
 * Format: [YYYY-MM-DD HH:MM TZ]
 */
function formatTimestamp(timezone: string): string {
  const now = new Date();

  try {
    // Use Intl.DateTimeFormat for timezone-aware formatting
    const formatter = new Intl.DateTimeFormat('en-US', {
      timeZone: timezone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
      timeZoneName: 'short',
    });

    const parts = formatter.formatToParts(now);
    const get = (type: string): string =>
      parts.find((p) => p.type === type)?.value ?? '';

    const year = get('year');
    const month = get('month');
    const day = get('day');
    const hour = get('hour');
    const minute = get('minute');
    const tz = get('timeZoneName');

    return `[${year}-${month}-${day} ${hour}:${minute} ${tz}]`;
  } catch {
    // Fallback to UTC if timezone is invalid
    const iso = now.toISOString();
    return `[${iso.slice(0, 16).replace('T', ' ')} UTC]`;
  }
}
