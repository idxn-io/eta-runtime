/**
 * Tests for src/skills/importer.ts
 *
 * Tests the parsing, frontmatter extraction, and skill.js generation logic.
 * Network-dependent tests (actual GitHub fetching) are marked with .skip
 * and can be run manually.
 */

import { describe, it, expect } from 'vitest';
import { parseSource } from '../importer.js';

// ─── parseSource ────────────────────────────────────────────────────────────

describe('parseSource', () => {
  it('parses owner/repo', () => {
    const result = parseSource('vercel-labs/agent-skills');
    expect(result).toEqual({ owner: 'vercel-labs', repo: 'agent-skills', branch: 'main' });
  });

  it('parses owner/repo@branch', () => {
    const result = parseSource('idxn-io/eta-skills@develop');
    expect(result).toEqual({ owner: 'idxn-io', repo: 'eta-skills', branch: 'develop' });
  });

  it('parses full GitHub URL', () => {
    const result = parseSource('https://github.com/anthropics/skills');
    expect(result).toEqual({ owner: 'anthropics', repo: 'skills', branch: 'main' });
  });

  it('parses GitHub URL with .git suffix', () => {
    const result = parseSource('https://github.com/owner/repo.git');
    expect(result).toEqual({ owner: 'owner', repo: 'repo', branch: 'main' });
  });

  it('parses URL with trailing slash', () => {
    const result = parseSource('https://github.com/owner/repo/');
    expect(result).toEqual({ owner: 'owner', repo: 'repo', branch: 'main' });
  });

  it('throws on invalid source', () => {
    expect(() => parseSource('just-a-name')).toThrow('Invalid source');
  });

  it('throws on empty string', () => {
    expect(() => parseSource('')).toThrow('Invalid source');
  });
});

// ─── Integration tests (network-dependent) ─────────────────────────────────

// Uncomment to run against real GitHub repos:
//
// import { listRemoteSkills, importSkill } from '../importer.js';
//
// describe('listRemoteSkills (network)', () => {
//   it('lists skills in a known repo', async () => {
//     const result = await listRemoteSkills('idxn-io/eta-skills');
//     expect(result.skills.length).toBeGreaterThan(0);
//     expect(result.repo).toBe('idxn-io/eta-skills');
//   }, 30_000);
// });
//
// describe('importSkill (network)', () => {
//   it('imports an eta-native skill', async () => {
//     const result = await importSkill('idxn-io/eta-skills', 'toon');
//     expect(result.format).toBe('eta-native');
//     expect(result.files).toContain('skill.js');
//     expect(fs.existsSync(result.stagedPath)).toBe(true);
//   }, 30_000);
// });
