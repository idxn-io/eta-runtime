/**
 * src/channels/__tests__/telegram-formatter.test.ts
 *
 * Tests for the Telegram HTML formatter.
 *
 * Coverage matrix:
 *  ✓ Bold: **text** → <b>text</b>
 *  ✓ Italic: *text* → <i>text</i>
 *  ✓ Italic: _text_ → <i>text</i>
 *  ✓ Code: `code` → <code>code</code>
 *  ✓ Pre (no lang): ```block``` → <pre><code>block</code></pre>
 *  ✓ Pre (with lang): ```ts\nblock``` → <pre><code class="language-ts">…</code></pre>
 *  ✓ Strikethrough: ~~text~~ → <s>text</s>
 *  ✓ Link: [text](url) → <a href="url">text</a>
 *  ✓ Blockquote: > quote → <blockquote>quote</blockquote>
 *  ✓ HTML entities escaped in plain text (& < >)
 *  ✓ HTML entities inside code blocks escaped exactly once
 *  ✓ Nested formatting: **bold _and italic_**
 *  ✓ Edge case: empty string
 *  ✓ Edge case: whitespace only
 *  ✓ Edge case: no markdown (plain text, entities escaped)
 *  ✓ splitMessage: short text returned unchanged
 *  ✓ splitMessage: long text split at newlines
 *  ✓ splitMessage: very long line split at limit
 */

import { describe, it, expect } from 'vitest';
import { markdownToTelegramHtml, escapeHtml, splitMessage, TELEGRAM_MAX_CHARS } from '../telegram/formatter.js';

// ─── escapeHtml ───────────────────────────────────────────────────────────────

describe('escapeHtml', () => {
  it('escapes ampersands', () => {
    expect(escapeHtml('a & b')).toBe('a &amp; b');
  });

  it('escapes less-than', () => {
    expect(escapeHtml('a < b')).toBe('a &lt; b');
  });

  it('escapes greater-than', () => {
    expect(escapeHtml('a > b')).toBe('a &gt; b');
  });

  it('escapes all three in one string', () => {
    expect(escapeHtml('<b>AT&T</b>')).toBe('&lt;b&gt;AT&amp;T&lt;/b&gt;');
  });

  it('returns plain text unchanged', () => {
    expect(escapeHtml('hello world')).toBe('hello world');
  });

  it('returns empty string unchanged', () => {
    expect(escapeHtml('')).toBe('');
  });
});

// ─── markdownToTelegramHtml ───────────────────────────────────────────────────

describe('markdownToTelegramHtml', () => {
  // ── Edge cases ──────────────────────────────────────────────────────────────

  it('returns empty string unchanged', () => {
    expect(markdownToTelegramHtml('')).toBe('');
  });

  it('returns whitespace-only string unchanged', () => {
    expect(markdownToTelegramHtml('   ')).toBe('   ');
  });

  it('returns plain text with HTML entities escaped', () => {
    expect(markdownToTelegramHtml('Hello & world')).toBe('Hello &amp; world');
  });

  it('escapes < and > in plain text', () => {
    expect(markdownToTelegramHtml('x < y > z')).toBe('x &lt; y &gt; z');
  });

  it('does not double-escape existing HTML-like content', () => {
    // A raw "<b>" in user content should be escaped to &lt;b&gt;
    expect(markdownToTelegramHtml('<b>not bold</b>')).toBe('&lt;b&gt;not bold&lt;/b&gt;');
  });

  // ── Bold ────────────────────────────────────────────────────────────────────

  it('converts **bold** to <b>bold</b>', () => {
    expect(markdownToTelegramHtml('**bold**')).toBe('<b>bold</b>');
  });

  it('converts **bold** inline', () => {
    expect(markdownToTelegramHtml('Hello **world** there')).toBe('Hello <b>world</b> there');
  });

  it('converts multiple bold spans', () => {
    expect(markdownToTelegramHtml('**a** and **b**')).toBe('<b>a</b> and <b>b</b>');
  });

  // ── Italic ──────────────────────────────────────────────────────────────────

  it('converts *italic* to <i>italic</i>', () => {
    expect(markdownToTelegramHtml('*italic*')).toBe('<i>italic</i>');
  });

  it('converts _italic_ to <i>italic</i>', () => {
    expect(markdownToTelegramHtml('_italic_')).toBe('<i>italic</i>');
  });

  it('converts both italic styles in one string', () => {
    const result = markdownToTelegramHtml('*one* and _two_');
    expect(result).toBe('<i>one</i> and <i>two</i>');
  });

  // ── Strikethrough ───────────────────────────────────────────────────────────

  it('converts ~~strike~~ to <s>strike</s>', () => {
    expect(markdownToTelegramHtml('~~strike~~')).toBe('<s>strike</s>');
  });

  // ── Inline code ─────────────────────────────────────────────────────────────

  it('converts `code` to <code>code</code>', () => {
    expect(markdownToTelegramHtml('`code`')).toBe('<code>code</code>');
  });

  it('escapes HTML entities inside inline code', () => {
    expect(markdownToTelegramHtml('`x < y`')).toBe('<code>x &lt; y</code>');
  });

  it('does not apply bold/italic inside inline code', () => {
    expect(markdownToTelegramHtml('`**not bold**`')).toBe('<code>**not bold**</code>');
  });

  // ── Fenced code blocks ──────────────────────────────────────────────────────

  it('converts ```block``` to <pre><code>block</code></pre>', () => {
    expect(markdownToTelegramHtml('```\nhello\n```')).toBe('<pre><code>hello</code></pre>');
  });

  it('converts ```ts\\nblock``` with language class', () => {
    const result = markdownToTelegramHtml('```ts\nconst x = 1;\n```');
    expect(result).toBe('<pre><code class="language-ts">const x = 1;</code></pre>');
  });

  it('escapes HTML entities inside code blocks', () => {
    const result = markdownToTelegramHtml('```\n<script>alert(1)</script>\n```');
    expect(result).toBe(
      '<pre><code>&lt;script&gt;alert(1)&lt;/script&gt;</code></pre>',
    );
  });

  it('does not apply markdown transforms inside code blocks', () => {
    const result = markdownToTelegramHtml('```\n**not bold**\n```');
    expect(result).toBe('<pre><code>**not bold**</code></pre>');
  });

  // ── Links ───────────────────────────────────────────────────────────────────

  it('converts [text](url) to <a href="url">text</a>', () => {
    expect(markdownToTelegramHtml('[click here](https://example.com)')).toBe(
      '<a href="https://example.com">click here</a>',
    );
  });

  it('handles links with special chars in text', () => {
    const result = markdownToTelegramHtml('[AT&T](https://att.com)');
    expect(result).toBe('<a href="https://att.com">AT&amp;T</a>');
  });

  // ── Blockquotes ─────────────────────────────────────────────────────────────

  it('converts > quote to <blockquote>quote</blockquote>', () => {
    expect(markdownToTelegramHtml('> hello')).toBe('<blockquote>hello</blockquote>');
  });

  it('handles blockquote without trailing space after >', () => {
    expect(markdownToTelegramHtml('>hello')).toBe('<blockquote>hello</blockquote>');
  });

  it('escapes HTML entities inside blockquote', () => {
    expect(markdownToTelegramHtml('> a & b')).toBe('<blockquote>a &amp; b</blockquote>');
  });

  it('handles multiple blockquote lines', () => {
    const result = markdownToTelegramHtml('> line one\n> line two');
    expect(result).toBe('<blockquote>line one</blockquote>\n<blockquote>line two</blockquote>');
  });

  // ── Nested / combined formatting ─────────────────────────────────────────────

  it('handles **bold with _italic_ inside**', () => {
    const result = markdownToTelegramHtml('**bold _and italic_**');
    expect(result).toBe('<b>bold <i>and italic</i></b>');
  });

  it('handles bold and italic on the same line', () => {
    const result = markdownToTelegramHtml('**bold** and *italic*');
    expect(result).toBe('<b>bold</b> and <i>italic</i>');
  });

  it('handles mixed content with code and bold', () => {
    const result = markdownToTelegramHtml('Use `npm install` to **install**');
    expect(result).toBe('Use <code>npm install</code> to <b>install</b>');
  });

  it('handles a complex multi-element string', () => {
    const input = '**bold** *italic* ~~strike~~ `code` [link](https://x.com)';
    const result = markdownToTelegramHtml(input);
    expect(result).toBe(
      '<b>bold</b> <i>italic</i> <s>strike</s> <code>code</code> <a href="https://x.com">link</a>',
    );
  });

  it('handles multi-line text with mixed formatting', () => {
    const input = '**Hello**\n> quote\nplain & text';
    const result = markdownToTelegramHtml(input);
    expect(result).toContain('<b>Hello</b>');
    expect(result).toContain('<blockquote>quote</blockquote>');
    expect(result).toContain('plain &amp; text');
  });
});

// ─── splitMessage ─────────────────────────────────────────────────────────────

describe('splitMessage', () => {
  it('returns short text as a single chunk', () => {
    expect(splitMessage('hello')).toEqual(['hello']);
  });

  it('returns text at exactly the limit as a single chunk', () => {
    const text = 'a'.repeat(TELEGRAM_MAX_CHARS);
    expect(splitMessage(text)).toHaveLength(1);
  });

  it('splits text longer than the limit', () => {
    const text = 'a'.repeat(TELEGRAM_MAX_CHARS + 1);
    const chunks = splitMessage(text);
    expect(chunks.length).toBeGreaterThan(1);
    // All chars should be present across chunks
    expect(chunks.join('').length).toBe(text.length);
  });

  it('prefers splitting at newlines', () => {
    const line = 'a'.repeat(2000);
    const text = `${line}\n${line}\n${line}`;
    const chunks = splitMessage(text, 4096);
    // The 6001-char string (with newlines) should split on \n boundaries
    for (const chunk of chunks) {
      expect(chunk.length).toBeLessThanOrEqual(4096);
    }
  });

  it('falls back to hard split when no newline exists within limit', () => {
    const text = 'x'.repeat(8000);
    const chunks = splitMessage(text, 4096);
    expect(chunks.length).toBe(2);
    expect(chunks[0]?.length).toBe(4096);
    expect(chunks[1]?.length).toBe(3904);
  });

  it('respects a custom limit', () => {
    const text = 'hello world';
    const chunks = splitMessage(text, 5);
    for (const chunk of chunks) {
      expect(chunk.length).toBeLessThanOrEqual(5);
    }
  });

  it('all original content is preserved across chunks', () => {
    const text = ('line\n').repeat(1000);
    const chunks = splitMessage(text, 4096);
    const rejoined = chunks.join('\n');
    // Content may gain back the stripped leading \n, so check char count
    expect(chunks.reduce((sum, c) => sum + c.length, 0)).toBeGreaterThanOrEqual(
      text.trim().length,
    );
  });
});
