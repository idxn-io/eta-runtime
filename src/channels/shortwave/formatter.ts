/**
 * src/channels/shortwave/formatter.ts
 *
 * Converts between markdown and IRC formatting codes.
 * IRC codes: \x02 bold, \x1D italic, \x1F underline, \x03 color, \x0F reset
 */

// IRC formatting codes
const BOLD = '\x02';
const ITALIC = '\x1D';
const RESET = '\x0F';

/**
 * Convert markdown to IRC formatting.
 * Handles: **bold**, *italic*, strips headers/links/images.
 */
export function markdownToIrc(text: string): string {
  let result = text;

  // **bold** → IRC bold
  result = result.replace(/\*\*(.+?)\*\*/g, `${BOLD}$1${BOLD}`);

  // *italic* (but not **bold**)
  result = result.replace(/(?<!\*)\*(?!\*)(.+?)(?<!\*)\*(?!\*)/g, `${ITALIC}$1${ITALIC}`);

  // Strip markdown headers
  result = result.replace(/^#{1,6}\s+/gm, '');

  // [text](url) → text (url)
  result = result.replace(/\[([^\]]+)\]\(([^)]+)\)/g, '$1 ($2)');

  // Strip images
  result = result.replace(/!\[([^\]]*)\]\([^)]+\)/g, '$1');

  return result;
}

/**
 * Strip all IRC formatting codes from text.
 */
export function stripIrcFormatting(text: string): string {
  // eslint-disable-next-line no-control-regex
  return text.replace(/[\x02\x1D\x1F\x0F\x16]|\x03(\d{1,2}(,\d{1,2})?)?/g, '');
}

/**
 * Split a message into IRC-safe chunks.
 * IRC lines are limited to 512 bytes total including PRIVMSG overhead.
 * We use 400 chars as a safe limit.
 */
export function splitMessage(text: string, maxLen: number = 400): string[] {
  if (text.length <= maxLen) return [text];

  const chunks: string[] = [];
  const lines = text.split('\n');

  let current = '';
  for (const line of lines) {
    if (current.length + line.length + 1 > maxLen && current.length > 0) {
      chunks.push(current);
      current = '';
    }
    if (line.length > maxLen) {
      // Force-split long lines
      if (current) { chunks.push(current); current = ''; }
      for (let i = 0; i < line.length; i += maxLen) {
        chunks.push(line.slice(i, i + maxLen));
      }
    } else {
      current += (current ? '\n' : '') + line;
    }
  }
  if (current) chunks.push(current);

  return chunks;
}
