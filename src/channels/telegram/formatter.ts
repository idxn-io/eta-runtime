/**
 * src/channels/telegram/formatter.ts
 *
 * Converts a markdown subset to Telegram's supported HTML parse mode.
 *
 * Telegram supports: <b>, <i>, <u>, <s>, <code>, <pre>, <a href="">, <blockquote>
 *
 * Processing order is critical:
 *   1. Extract fenced code blocks → placeholders (protect from further transforms)
 *   2. Extract inline code → placeholders
 *   3. Extract blockquotes → placeholders (must happen before > is escaped)
 *   4. Escape &, <, > in remaining plain text
 *   5. Apply bold / italic / strikethrough / link transforms
 *   6. Restore placeholders
 *
 * This order ensures:
 *   - HTML entities inside code blocks are escaped exactly once
 *   - Markdown symbols inside code spans are not processed as markup
 *   - Blockquote `>` is not double-escaped
 *   - Bold is resolved before italic (`**x**` before `*x*`) to avoid mis-parsing
 */

// ─── Helpers ──────────────────────────────────────────────────────────────────

/**
 * Escape the three HTML special characters that Telegram requires escaped
 * even inside its HTML parse mode.
 */
export function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

// ─── Main converter ───────────────────────────────────────────────────────────

/**
 * Convert a markdown subset to Telegram-compatible HTML.
 *
 * Supported conversions:
 *   ```lang\nblock```  →  <pre><code class="language-lang">block</code></pre>
 *   `code`             →  <code>code</code>
 *   **bold**           →  <b>bold</b>
 *   *italic*           →  <i>italic</i>
 *   _italic_           →  <i>italic</i>
 *   ~~strike~~         →  <s>strike</s>
 *   [text](url)        →  <a href="url">text</a>
 *   > quote            →  <blockquote>quote</blockquote>
 *
 * All non-markup text has &, <, > escaped before output.
 */
export function markdownToTelegramHtml(markdown: string): string {
  if (!markdown) return markdown;

  // Accumulated protected HTML snippets; referenced by index in placeholders
  const protected_: string[] = [];

  /** Stash an HTML snippet and return its placeholder token */
  const stash = (html: string): string => {
    protected_.push(html);
    return `\x02${protected_.length - 1}\x03`;
  };

  let out = markdown;

  // ── Step 1: Fenced code blocks ─────────────────────────────────────────────
  // Must come first to protect their content from all other transforms.
  // Regex: optional lang identifier after ```, then newline-or-nothing, then content, then ```
  out = out.replace(/```(\w*)\r?\n?([\s\S]*?)```/g, (_m, lang: string, code: string) => {
    // Trim trailing newline that is conventionally included before closing ```
    const safeCode = escapeHtml(code.replace(/\n$/, ''));
    const langAttr = lang ? ` class="language-${escapeHtml(lang)}"` : '';
    return stash(`<pre><code${langAttr}>${safeCode}</code></pre>`);
  });

  // ── Step 2: Inline code ────────────────────────────────────────────────────
  out = out.replace(/`([^`\n]+)`/g, (_m, code: string) => {
    return stash(`<code>${escapeHtml(code)}</code>`);
  });

  // ── Step 3: Blockquotes (before > is escaped) ─────────────────────────────
  // Match lines that begin with optional whitespace then > (standard Markdown)
  out = out.replace(/^[ \t]*> ?(.*)/gm, (_m, content: string) => {
    return stash(`<blockquote>${escapeHtml(content)}</blockquote>`);
  });

  // ── Step 4: Escape HTML entities in non-placeholder text ──────────────────
  // Split on placeholder tokens, escape only the plain-text segments.
  out = out
    .split(/(\x02\d+\x03)/)
    .map((seg) => (/^\x02\d+\x03$/.test(seg) ? seg : escapeHtml(seg)))
    .join('');

  // ── Step 5: Markdown → HTML tags ──────────────────────────────────────────
  // Bold before italic so ** is not mistaken for a doubled * italic delimiter.
  out = out.replace(/\*\*(.+?)\*\*/gs, '<b>$1</b>');
  out = out.replace(/\*(.+?)\*/gs, '<i>$1</i>');
  out = out.replace(/_(.+?)_/gs, '<i>$1</i>');
  out = out.replace(/~~(.+?)~~/gs, '<s>$1</s>');
  // Links — href content is whatever the author wrote; Telegram will validate.
  out = out.replace(/\[([^\]]+)\]\(([^)]+)\)/g, '<a href="$2">$1</a>');

  // ── Step 6: Restore protected snippets ────────────────────────────────────
  out = out.replace(/\x02(\d+)\x03/g, (_m, idx: string) => {
    return protected_[parseInt(idx, 10)] ?? '';
  });

  return out;
}

// ─── Chunking ─────────────────────────────────────────────────────────────────

/** Telegram's per-message character limit for HTML-mode messages */
export const TELEGRAM_MAX_CHARS = 4096;

/**
 * Split a long message into chunks that fit within Telegram's 4096-char limit.
 * Splitting is done on newline boundaries where possible to avoid mid-paragraph
 * cuts. Falls back to hard splits if a single paragraph exceeds the limit.
 */
export function splitMessage(text: string, limit = TELEGRAM_MAX_CHARS): string[] {
  if (text.length <= limit) return [text];

  const chunks: string[] = [];
  let remaining = text;

  while (remaining.length > limit) {
    // Prefer a split at the last newline within the window
    let splitAt = remaining.lastIndexOf('\n', limit);
    if (splitAt <= 0) splitAt = limit;

    chunks.push(remaining.slice(0, splitAt));
    remaining = remaining.slice(splitAt).replace(/^\n/, '');
  }

  if (remaining.length > 0) chunks.push(remaining);
  return chunks;
}
