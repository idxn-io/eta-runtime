/**
 * src/memory/__tests__/vector-store.test.ts
 *
 * Tests for the in-memory cosine similarity vector store.
 */

import { describe, it, expect, beforeEach } from 'vitest';
import { VectorStore } from '../vector-store.js';
import type { VectorEntry } from '../types.js';

// ─── Helpers ──────────────────────────────────────────────────────────────────

/** Build a simple unit vector in 4-dimensional space */
function makeEntry(
  id: string,
  path: string,
  embedding: number[],
  text = 'sample text',
  startLine = 1,
  endLine = 5,
): VectorEntry {
  return { id, path, startLine, endLine, text, embedding };
}

/** Create a normalized vector: [x, 0, 0, 0] */
function unitVec(dims: number, hotDim: number, value = 1): number[] {
  const v = new Array<number>(dims).fill(0);
  v[hotDim] = value;
  return v;
}

// ─── Tests ────────────────────────────────────────────────────────────────────

describe('VectorStore', () => {
  let store: VectorStore;

  beforeEach(() => {
    store = new VectorStore();
  });

  // ─── size ─────────────────────────────────────────────────────────────────

  it('starts with size 0', () => {
    expect(store.size).toBe(0);
  });

  it('reflects size after upsert', () => {
    store.upsert([
      makeEntry('a:1-5', 'a.md', unitVec(4, 0)),
      makeEntry('b:1-5', 'b.md', unitVec(4, 1)),
    ]);
    expect(store.size).toBe(2);
  });

  // ─── upsert ───────────────────────────────────────────────────────────────

  it('upsert adds new entries', () => {
    store.upsert([makeEntry('a:1-5', 'a.md', unitVec(4, 0))]);
    expect(store.size).toBe(1);
  });

  it('upsert replaces duplicate ids', () => {
    const original = makeEntry('a:1-5', 'a.md', unitVec(4, 0), 'original');
    const updated = makeEntry('a:1-5', 'a.md', unitVec(4, 0), 'updated');
    store.upsert([original]);
    store.upsert([updated]);
    expect(store.size).toBe(1);
    // After search, the updated text should appear
    const results = store.search(unitVec(4, 0));
    expect(results[0]?.snippet).toBe('updated');
  });

  it('upsert accumulates distinct ids', () => {
    store.upsert([makeEntry('a:1-5', 'a.md', unitVec(4, 0))]);
    store.upsert([makeEntry('a:6-10', 'a.md', unitVec(4, 1))]);
    expect(store.size).toBe(2);
  });

  // ─── removeByPath ─────────────────────────────────────────────────────────

  it('removeByPath removes matching entries', () => {
    store.upsert([
      makeEntry('a.md:1-5', 'a.md', unitVec(4, 0)),
      makeEntry('a.md:6-10', 'a.md', unitVec(4, 1)),
      makeEntry('b.md:1-5', 'b.md', unitVec(4, 2)),
    ]);
    store.removeByPath('a.md');
    expect(store.size).toBe(1);
  });

  it('removeByPath does not remove non-matching entries', () => {
    store.upsert([
      makeEntry('a.md:1-5', 'a.md', unitVec(4, 0)),
      makeEntry('b.md:1-5', 'b.md', unitVec(4, 1)),
    ]);
    store.removeByPath('b.md');
    expect(store.size).toBe(1);
  });

  it('removeByPath on empty store is a no-op', () => {
    expect(() => store.removeByPath('any.md')).not.toThrow();
    expect(store.size).toBe(0);
  });

  it('removeByPath uses prefix match', () => {
    // 'memory/' should NOT remove 'MEMORY.md' (case-sensitive, different prefix)
    store.upsert([
      makeEntry('memory/2026-01-01.md:1-5', 'memory/2026-01-01.md', unitVec(4, 0)),
      makeEntry('MEMORY.md:1-5', 'MEMORY.md', unitVec(4, 1)),
    ]);
    store.removeByPath('memory/');
    expect(store.size).toBe(1);
  });

  // ─── search — empty ────────────────────────────────────────────────────────

  it('returns empty results when store is empty', () => {
    const results = store.search(unitVec(4, 0));
    expect(results).toEqual([]);
  });

  it('returns empty results for empty query vector', () => {
    store.upsert([makeEntry('a:1-5', 'a.md', unitVec(4, 0))]);
    const results = store.search([]);
    expect(results).toEqual([]);
  });

  // ─── search — similarity ──────────────────────────────────────────────────

  it('returns the best match by cosine similarity', () => {
    // Entry 0 is aligned with query; Entry 1 is orthogonal
    store.upsert([
      makeEntry('a:1-5', 'a.md', [1, 0, 0, 0], 'perfect match'),
      makeEntry('b:1-5', 'b.md', [0, 1, 0, 0], 'orthogonal'),
    ]);
    const results = store.search([1, 0, 0, 0], { minScore: 0.0 });
    expect(results[0]?.snippet).toBe('perfect match');
    expect(results[0]?.score).toBeCloseTo(1.0);
  });

  it('filters out results below minScore', () => {
    store.upsert([
      makeEntry('a:1-5', 'a.md', [1, 0, 0, 0], 'match'),
      makeEntry('b:1-5', 'b.md', [0, 1, 0, 0], 'no match'),
    ]);
    // Only the exact match should pass a minScore of 0.9
    const results = store.search([1, 0, 0, 0], { minScore: 0.9 });
    expect(results).toHaveLength(1);
    expect(results[0]?.snippet).toBe('match');
  });

  it('respects maxResults', () => {
    // Add 5 entries all with nonzero similarity
    for (let i = 0; i < 5; i++) {
      store.upsert([makeEntry(`e${i}:1-5`, `f${i}.md`, [1, i * 0.1, 0, 0])]);
    }
    const results = store.search([1, 0, 0, 0], { maxResults: 3, minScore: 0 });
    expect(results).toHaveLength(3);
  });

  it('sorts results by score descending', () => {
    store.upsert([
      makeEntry('low:1-5', 'low.md', [0.6, 0.8, 0, 0], 'medium'),
      makeEntry('high:1-5', 'high.md', [1, 0, 0, 0], 'perfect'),
      makeEntry('mid:1-5', 'mid.md', [0.9, 0.1, 0, 0], 'high'),
    ]);
    const results = store.search([1, 0, 0, 0], { minScore: 0 });
    // Should be sorted highest first
    for (let i = 1; i < results.length; i++) {
      expect(results[i - 1]!.score).toBeGreaterThanOrEqual(results[i]!.score);
    }
  });

  it('result shape includes path, startLine, endLine, score, snippet', () => {
    store.upsert([
      makeEntry('a.md:3-7', 'a.md', [1, 0, 0, 0], 'hello world', 3, 7),
    ]);
    const results = store.search([1, 0, 0, 0], { minScore: 0 });
    expect(results[0]).toMatchObject({
      path: 'a.md',
      startLine: 3,
      endLine: 7,
      snippet: 'hello world',
    });
    expect(typeof results[0]?.score).toBe('number');
  });

  // ─── default options ───────────────────────────────────────────────────────

  it('uses default maxResults=10 and minScore=0.3', () => {
    // Add 15 orthogonal entries — query aligned with only first 3
    for (let i = 0; i < 15; i++) {
      const emb = new Array<number>(16).fill(0);
      emb[i] = 1;
      store.upsert([makeEntry(`e${i}:1-5`, `f${i}.md`, emb)]);
    }
    // Query aligns with dim 0 only: score for dim0=1, rest=0
    const query = new Array<number>(16).fill(0);
    query[0] = 1;
    const results = store.search(query);
    // Only dim-0 entry should have score >= 0.3
    expect(results).toHaveLength(1);
    expect(results[0]?.score).toBeCloseTo(1.0);
  });
});
