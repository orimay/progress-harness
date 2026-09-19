import { describe, expect, it } from 'vitest';
import { servesThisStore } from './daemon.ts';

/**
 * The guard that stopped one project adopting another's daemon. Three trackers on this machine
 * share the legacy namespace `agent` AND the default port 27184, so "it serves our namespace" was
 * true of a daemon holding a different store — which answers every query with nothing and paints a
 * board of zeros over a tracker holding 32 tasks (user report, 2026-09-19).
 */
describe('servesThisStore', () => {
  const ROOT = '/Users/x/Projects/private';

  it('adopts the port when a process holding THIS store listens on it', () => {
    expect(
      servesThisStore(
        ROOT,
        27184,
        () => [57918],
        () => [27184],
      ),
    ).toBe(true);
  });

  it('refuses a port that no holder of this store listens on', () => {
    expect(
      servesThisStore(
        ROOT,
        27184,
        () => [57918],
        () => [62136],
      ),
    ).toBe(false);
  });

  it('refuses when this store has no daemon at all — whatever answers there is not ours', () => {
    expect(
      servesThisStore(
        ROOT,
        27184,
        () => [],
        () => [27184],
      ),
    ).toBe(false);
  });

  it('accepts when lsof cannot say which ports the holder listens on', () => {
    expect(
      servesThisStore(
        ROOT,
        27184,
        () => [57918],
        () => undefined,
      ),
    ).toBe(true);
  });

  it('accepts when the process listing itself fails: no evidence is not counter-evidence', () => {
    const boom = () => {
      throw new Error('ps failed');
    };
    expect(servesThisStore(ROOT, 27184, boom, () => [27184])).toBe(true);
  });
});
