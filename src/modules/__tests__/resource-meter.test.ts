/**
 * Tests for ResourceMeter — per-module resource metering with fatigue throttling.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { ResourceMeter } from '../resource-meter.js';
import type { ResourceCategory } from '../resource-meter.js';

describe('ResourceMeter', () => {
  let meter: ResourceMeter;

  beforeEach(() => {
    meter = new ResourceMeter('test-module', {
      exec: 10,
      http: 20,
      message: 5,
      inference: 2,
    });
  });

  // ─── Basic counting ─────────────────────────────────────────────────────

  it('starts with zero usage', () => {
    const usage = meter.usage();
    expect(usage.counts.exec).toBe(0);
    expect(usage.counts.http).toBe(0);
    expect(usage.counts.message).toBe(0);
    expect(usage.counts.inference).toBe(0);
    expect(usage.overall).toBe(0);
  });

  it('tracks exec calls', async () => {
    // Use recordMessage as a proxy since exec actually runs commands
    await meter.recordMessage();
    await meter.recordMessage();
    const usage = meter.usage();
    expect(usage.counts.message).toBe(2);
    expect(usage.fatigue.message).toBeCloseTo(0.4, 1); // 2/5
  });

  it('tracks inference calls', async () => {
    await meter.recordInference();
    const usage = meter.usage();
    expect(usage.counts.inference).toBe(1);
    expect(usage.fatigue.inference).toBeCloseTo(0.5, 1); // 1/2
  });

  // ─── Fatigue levels ─────────────────────────────────────────────────────

  it('reports not fatigued in green zone', async () => {
    await meter.recordMessage(); // 1/5 = 0.2
    expect(meter.isFatigued()).toBe(false);
    expect(meter.isCritical()).toBe(false);
  });

  it('reports fatigued in yellow zone', async () => {
    // Push message to 3/5 = 0.6 (above 0.5 green threshold)
    await meter.recordMessage();
    await meter.recordMessage();
    await meter.recordMessage();
    expect(meter.isFatigued()).toBe(true);
    expect(meter.isCritical()).toBe(false);
  });

  it('reports critical at limit', async () => {
    // Push message to 5/5 = 1.0
    for (let i = 0; i < 5; i++) {
      await meter.recordMessage();
    }
    expect(meter.isCritical()).toBe(true);
  });

  it('overall fatigue is max across categories', async () => {
    // message: 3/5 = 0.6, inference untouched = 0
    await meter.recordMessage();
    await meter.recordMessage();
    await meter.recordMessage();
    expect(meter.fatigue()).toBeCloseTo(0.6, 1);
  });

  // ─── Fatigue delays ─────────────────────────────────────────────────────

  it('does not delay in green zone', async () => {
    const start = Date.now();
    await meter.recordMessage(); // 1/5 = 0.2
    const elapsed = Date.now() - start;
    expect(elapsed).toBeLessThan(50); // No delay
  });

  it('adds delay in yellow zone', async () => {
    // First fill to yellow zone without timing
    await meter.recordMessage(); // 0.2
    await meter.recordMessage(); // 0.4
    await meter.recordMessage(); // 0.6 — now in yellow

    const start = Date.now();
    await meter.recordMessage(); // 0.8 — deeper yellow, should delay
    const elapsed = Date.now() - start;
    // Should have some delay (at least a small amount)
    // Yellow delay is up to 500ms, at 0.8 fatigue it should be significant
    expect(elapsed).toBeGreaterThanOrEqual(100);
  });

  // ─── Limits ─────────────────────────────────────────────────────────────

  it('returns configured limits', () => {
    const limits = meter.getLimits();
    expect(limits.exec).toBe(10);
    expect(limits.http).toBe(20);
    expect(limits.message).toBe(5);
    expect(limits.inference).toBe(2);
  });

  it('uses default limits when none provided', () => {
    const defaultMeter = new ResourceMeter('default-test');
    const limits = defaultMeter.getLimits();
    expect(limits.exec).toBe(30);
    expect(limits.http).toBe(60);
    expect(limits.message).toBe(12);
    expect(limits.inference).toBe(4);
  });

  // ─── Exec metering ─────────────────────────────────────────────────────

  it('exec runs commands and meters them', async () => {
    const result = await meter.exec('echo hello');
    expect(result).toBe('hello');
    expect(meter.usage().counts.exec).toBe(1);
  });

  it('exec returns error output on failure', async () => {
    const result = await meter.exec('false');
    expect(typeof result).toBe('string'); // Error message, not thrown
    expect(meter.usage().counts.exec).toBe(1); // Still counted
  });

  // ─── Fetch metering ────────────────────────────────────────────────────

  it('fetch meters HTTP calls', async () => {
    // This will fail (no server) but should still count
    await meter.fetch('http://localhost:1/nonexistent', { timeout: 2000 });
    expect(meter.usage().counts.http).toBe(1);
  });

  // ─── Usage snapshot ─────────────────────────────────────────────────────

  it('usage snapshot has all required fields', async () => {
    await meter.recordMessage();
    const snap = meter.usage();
    expect(snap).toHaveProperty('counts');
    expect(snap).toHaveProperty('fatigue');
    expect(snap).toHaveProperty('overall');
    expect(snap).toHaveProperty('windowStart');
    expect(typeof snap.windowStart).toBe('number');
    expect(snap.counts.message).toBe(1);
  });

  // ─── Console warnings ──────────────────────────────────────────────────

  it('logs warning when entering yellow zone', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    // Push to yellow threshold (0.8): 4/5 = 0.8
    await meter.recordMessage();
    await meter.recordMessage();
    await meter.recordMessage();
    await meter.recordMessage();
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining('message fatigue'),
    );
    warnSpy.mockRestore();
  });

  it('logs error when entering red zone', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    // Push to red: 5/5 = 1.0
    for (let i = 0; i < 5; i++) {
      await meter.recordMessage();
    }
    expect(errorSpy).toHaveBeenCalledWith(
      expect.stringContaining('CRITICAL'),
    );
    errorSpy.mockRestore();
  });
});
