/**
 * src/core/__tests__/message-content.test.ts
 *
 * Tests for the MessageContent / ContentPart types and messageToText() helper.
 *
 * Coverage:
 *  ✓ messageToText returns plain string unchanged
 *  ✓ messageToText extracts text from ContentPart[]
 *  ✓ messageToText ignores image parts
 *  ✓ messageToText returns '' for empty ContentPart[]
 *  ✓ messageToText returns '' for all-image ContentPart[]
 *  ✓ messageToText concatenates multiple text parts
 *  ✓ messageToText handles ContentPart with undefined text
 */

import { describe, it, expect } from 'vitest';
import { messageToText } from '../event-types.js';
import type { ContentPart, MessageContent } from '../event-types.js';

describe('messageToText', () => {
  it('returns a plain string unchanged', () => {
    expect(messageToText('hello world')).toBe('hello world');
  });

  it('returns empty string for an empty string input', () => {
    expect(messageToText('')).toBe('');
  });

  it('extracts text from a text-only ContentPart array', () => {
    const parts: ContentPart[] = [{ type: 'text', text: 'hello world' }];
    expect(messageToText(parts)).toBe('hello world');
  });

  it('ignores image parts and returns only text', () => {
    const parts: ContentPart[] = [
      { type: 'text', text: 'describe this:' },
      { type: 'image', imageBase64: 'abc123', mimeType: 'image/jpeg' },
    ];
    expect(messageToText(parts)).toBe('describe this:');
  });

  it('returns empty string for an empty ContentPart array', () => {
    expect(messageToText([])).toBe('');
  });

  it('returns empty string for an all-image ContentPart array', () => {
    const parts: ContentPart[] = [
      { type: 'image', imageBase64: 'abc123', mimeType: 'image/jpeg' },
    ];
    expect(messageToText(parts)).toBe('');
  });

  it('concatenates multiple text parts', () => {
    const parts: ContentPart[] = [
      { type: 'text', text: 'Hello ' },
      { type: 'text', text: 'world' },
    ];
    expect(messageToText(parts)).toBe('Hello world');
  });

  it('handles ContentPart with undefined text gracefully', () => {
    const parts: ContentPart[] = [
      { type: 'text' }, // text is undefined
      { type: 'text', text: 'real text' },
    ];
    expect(messageToText(parts)).toBe('real text');
  });

  it('handles mixed text and image parts in order', () => {
    const parts: MessageContent = [
      { type: 'text', text: 'Part 1 ' },
      { type: 'image', imageBase64: 'abc', mimeType: 'image/png' },
      { type: 'text', text: 'Part 2' },
    ];
    expect(messageToText(parts)).toBe('Part 1 Part 2');
  });
});
