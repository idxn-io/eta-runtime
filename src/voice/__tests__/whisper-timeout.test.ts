import { describe, it, expect } from 'vitest';
import { transcribeTimeoutMs } from '../whisper-service-client.js';

describe('transcribeTimeoutMs', () => {
  it('covers the observed failures with headroom', () => {
    // 204 KB took 66 s and 655 KB took 97 s on the service; old flat limit was 60 s.
    expect(transcribeTimeoutMs(204_400)).toBeGreaterThan(66_000 * 2);
    expect(transcribeTimeoutMs(655_128)).toBeGreaterThan(97_000 * 2);
  });
  it('is capped', () => {
    expect(transcribeTimeoutMs(100_000_000)).toBe(15 * 60_000);
  });
});
