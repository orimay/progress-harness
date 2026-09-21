import { describe, expect, it } from 'vitest';
import { daemonPidsForStore, servesThisStore } from './daemon.ts';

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

/**
 * "I COULD NOT LOOK" IS NOT "NOBODY IS THERE" (measured 2026-09-20).
 *
 * `daemon-adopt-race.test.ts` failed about 1 run in 3 on a loaded machine and left orphaned
 * `surreal` processes behind. The cause was not the daemon: `ps` itself hit its 5s timeout
 * (`spawnSync /bin/sh ETIMEDOUT`, SIGTERM), the listing was swallowed, and an empty pid list went
 * back to `adoptStoreDaemon` — which reads it as "no daemon holds this store" and spawns a SECOND
 * writer on a held surrealkv store. One run got as far as SurrealDB's own
 * `Database at <root>/.guide/db/LOCK is already locked by another process`, which is the
 * 2026-08-19 corruption shape.
 */
describe('daemonPidsForStore when the process table cannot be read', () => {
  const ROOT = '/Users/x/Projects/private';
  const LINE = `57918 surreal start --bind 127.0.0.1:27184 surrealkv:${ROOT}/.guide/db`;

  it('retries a failing `ps` instead of reporting the store unheld', () => {
    let calls = 0;
    const flaky = (): string => {
      calls += 1;
      if (calls < 3) throw new Error('spawnSync /bin/sh ETIMEDOUT');
      return LINE;
    };
    expect(daemonPidsForStore(ROOT, flaky)).toEqual([57918]);
    expect(calls).toBe(3);
  });

  it('THROWS when it never gets a listing — never answers "nothing holds this store"', () => {
    expect(() =>
      daemonPidsForStore(ROOT, () => {
        throw new Error('spawnSync /bin/sh ETIMEDOUT');
      }),
    ).toThrow(/could not read the process table/);
  });

  it('still answers an empty list when `ps` really says nobody holds it', () => {
    expect(
      daemonPidsForStore(ROOT, () => '42690 surreal start surrealkv:/tmp/other/.guide/db'),
    ).toEqual([]);
  });
});
