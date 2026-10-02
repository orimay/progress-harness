import { describe, expect, it } from 'vitest';
import { cachedFor } from './config-cache.ts';

function counter() {
  let reads = 0;
  let clock = 0;
  const cache = cachedFor(
    5_000,
    () => ++reads,
    () => clock,
  );
  return { cache, tick: (ms: number) => (clock += ms), reads: () => reads };
}

describe('the config cache', () => {
  it('reads the settings and the disk once, not once per tracker write', () => {
    const c = counter();
    expect([c.cache.read(), c.cache.read(), c.cache.read()]).toEqual([1, 1, 1]);
    expect(c.reads()).toBe(1);
  });

  it('re-reads at once when the host knows something changed', () => {
    const c = counter();
    c.cache.read();
    c.cache.invalidate();
    expect(c.cache.read()).toBe(2);
  });

  it('never serves the answer for another root — a different key is a different question', () => {
    const c = counter();
    expect(c.cache.read('/a')).toBe(1);
    expect(c.cache.read('/b')).toBe(2);
    expect(c.cache.read('/b')).toBe(2);
  });

  it('re-reads after the TTL, so a folder created by another process still turns up', () => {
    const c = counter();
    c.cache.read();
    c.tick(4_999);
    expect(c.cache.read()).toBe(1);
    c.tick(1);
    expect(c.cache.read()).toBe(2);
  });

  it('peeks the last value for any root and age, without reading', () => {
    const c = counter();
    expect(c.cache.peek()).toBeUndefined();
    c.cache.read('/a');
    c.tick(60_000);
    expect(c.cache.peek()).toBe(1);
    expect(c.reads()).toBe(1);
  });
});
