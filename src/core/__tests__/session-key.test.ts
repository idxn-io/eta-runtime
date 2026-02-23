/**
 * src/core/__tests__/session-key.test.ts
 *
 * Tests for parseSessionKey utility.
 */

import { describe, it, expect } from 'vitest';
import { parseSessionKey } from '../session-key.js';

describe('parseSessionKey', () => {
  it('parses "main:<channel>:<userId>" format', () => {
    const result = parseSessionKey('main:telegram:123456789');
    expect(result.prefix).toBe('main');
    expect(result.channel).toBe('telegram');
    expect(result.target).toBe('123456789');
    expect(result.raw).toBe('main:telegram:123456789');
  });

  it('parses negative chat IDs (group chats)', () => {
    const result = parseSessionKey('main:telegram:-1001234567890');
    expect(result.prefix).toBe('main');
    expect(result.channel).toBe('telegram');
    expect(result.target).toBe('-1001234567890');
  });

  it('parses "main:<channel>:<scope>:<userId>" format (4 parts)', () => {
    const result = parseSessionKey('main:telegram:dm:123456789');
    expect(result.prefix).toBe('main');
    expect(result.channel).toBe('telegram');
    expect(result.target).toBe('dm:123456789');
  });

  it('parses "agent:main:<channel>:<userId>" format', () => {
    const result = parseSessionKey('agent:main:telegram:123456789');
    expect(result.prefix).toBe('agent');
    expect(result.channel).toBe('telegram');
    expect(result.target).toBe('123456789');
  });

  it('parses "agent:main:<channel>:<scope>:<userId>" format (5 parts)', () => {
    const result = parseSessionKey('agent:main:browser:dm:12345');
    expect(result.prefix).toBe('agent');
    expect(result.channel).toBe('browser');
    expect(result.target).toBe('dm:12345');
  });

  it('parses "subagent:<runId>" format', () => {
    const result = parseSessionKey('subagent:abc-123-def');
    expect(result.prefix).toBe('subagent');
    expect(result.channel).toBeUndefined();
    expect(result.target).toBeUndefined();
    expect(result.raw).toBe('subagent:abc-123-def');
  });

  it('parses "<channel>:<target>" format (scheduler delivery)', () => {
    const result = parseSessionKey('telegram:123456789');
    expect(result.prefix).toBe('direct');
    expect(result.channel).toBe('telegram');
    expect(result.target).toBe('123456789');
  });

  it('handles unknown single-part format gracefully', () => {
    const result = parseSessionKey('orphaned');
    expect(result.prefix).toBe('unknown');
    expect(result.channel).toBeUndefined();
    expect(result.target).toBeUndefined();
    expect(result.raw).toBe('orphaned');
  });

  it('always preserves raw session key', () => {
    const keys = [
      'main:telegram:123',
      'agent:main:browser:456',
      'subagent:uuid-here',
      'telegram:789',
      'weird',
    ];
    for (const key of keys) {
      expect(parseSessionKey(key).raw).toBe(key);
    }
  });
});
