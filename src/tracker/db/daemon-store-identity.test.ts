import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import {
  daemonPidsForStore,
  rememberedHolderServes,
  rememberHolder,
  servesStoreOnPort,
  servesThisStore,
} from './daemon.ts';

/**
 * The guard that stopped one project adopting another's daemon. Three trackers on this machine
 * share the legacy namespace `agent` AND the default port 27184, so "it serves our namespace" was
 * true of a daemon holding a different store — which answers every query with nothing and paints a
 * board of zeros over a tracker holding 32 tasks (user report, 2026-09-19).
 */
describe('servesThisStore', () => {
  const ROOT = '/Users/x/Projects/private';

  it('adopts the port when a process holding THIS store listens on it', async () => {
    expect(
      await servesThisStore(
        ROOT,
        27184,
        async () => [57918],
        async () => [27184],
      ),
    ).toBe(true);
  });

  it('refuses a port that no holder of this store listens on', async () => {
    expect(
      await servesThisStore(
        ROOT,
        27184,
        async () => [57918],
        async () => [62136],
      ),
    ).toBe(false);
  });

  it('refuses when this store has no daemon at all — whatever answers there is not ours', async () => {
    expect(
      await servesThisStore(
        ROOT,
        27184,
        async () => [],
        async () => [27184],
      ),
    ).toBe(false);
  });

  it('accepts when lsof cannot say which ports the holder listens on', async () => {
    expect(
      await servesThisStore(
        ROOT,
        27184,
        async () => [57918],
        async () => undefined,
      ),
    ).toBe(true);
  });

  it('accepts when the process listing itself fails: no evidence is not counter-evidence', async () => {
    const boom = async (): Promise<number[]> => {
      throw new Error('ps failed');
    };
    expect(await servesThisStore(ROOT, 27184, boom, async () => [27184])).toBe(true);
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

  it('retries a failing `ps` instead of reporting the store unheld', async () => {
    let calls = 0;
    const flaky = async (): Promise<string> => {
      calls += 1;
      if (calls < 3) throw new Error('spawnSync /bin/sh ETIMEDOUT');
      return LINE;
    };
    expect(await daemonPidsForStore(ROOT, flaky)).toEqual([57918]);
    expect(calls).toBe(3);
  });

  it('THROWS when it never gets a listing — never answers "nothing holds this store"', async () => {
    await expect(
      daemonPidsForStore(ROOT, async () => {
        throw new Error('spawnSync /bin/sh ETIMEDOUT');
      }),
    ).rejects.toThrow(/could not read the process table/);
  });

  it('still answers an empty list when `ps` really says nobody holds it', async () => {
    expect(
      await daemonPidsForStore(ROOT, async () => '42690 surreal start surrealkv:/tmp/other/.guide/db'),
    ).toEqual([]);
  });
});

describe('daemonPidsForStore across two spellings of one root', () => {
  // The CLI roots at a realpath'd cwd (`/private/tmp/X`), the extension at the workspace path
  // (`/tmp/X`): each must find the daemon the other spawned.
  const real = mkdtempSync(join(tmpdir(), 'store-identity-'));
  const alias = `${real}-alias`;
  symlinkSync(real, alias);
  afterAll(() => {
    rmSync(alias);
    rmSync(real, { recursive: true });
  });
  const holder = (root: string): string =>
    `57918 surreal start --bind 127.0.0.1:27184 surrealkv:${root}/.guide/db`;

  it('finds a daemon started on the symlinked path from the real path', async () => {
    expect(await daemonPidsForStore(real, async () => holder(alias))).toEqual([57918]);
  });

  it('finds a daemon started on the real path from the symlinked path', async () => {
    expect(await daemonPidsForStore(alias, async () => holder(real))).toEqual([57918]);
  });
});

/**
 * The confirmed holder is remembered in `.guide/daemon-holder`, so a lookup re-checks ONE pid
 * instead of re-reading the whole process table and running `lsof` on every connect.
 */
describe('the remembered store holder', () => {
  const root = mkdtempSync(join(tmpdir(), 'holder-cache-'));
  mkdirSync(join(root, '.guide'));
  afterAll(() => {
    rmSync(root, { recursive: true });
  });
  const line = (store: string, port: number): string =>
    `/x/surreal start --bind 127.0.0.1:${port} --allow-all surrealkv:${store}/.guide/db`;

  it('matches only a command line serving this store on this port', () => {
    expect(servesStoreOnPort(line(root, 27184), root, 27184)).toBe(true);
    expect(servesStoreOnPort(line(root, 27185), root, 27184)).toBe(false);
    expect(servesStoreOnPort(line('/tmp/other', 27184), root, 27184)).toBe(false);
    expect(servesStoreOnPort('/usr/bin/vim notes.txt', root, 27184)).toBe(false);
  });

  it('serves repeated lookups from one single-pid read each, never the full sweep', async () => {
    rememberHolder(root, 57918, 27184);
    const asked: number[] = [];
    const commandOf = async (pid: number): Promise<string> => {
      asked.push(pid);
      return line(root, 27184);
    };
    expect(await rememberedHolderServes(root, 27184, commandOf)).toBe(true);
    expect(await rememberedHolderServes(root, 27184, commandOf)).toBe(true);
    expect(asked).toEqual([57918, 57918]);
  });

  it('does not serve a holder that has exited, and forgets it', async () => {
    rememberHolder(root, 57918, 27184);
    expect(await rememberedHolderServes(root, 27184, async () => undefined)).toBe(false);
    expect(existsSync(join(root, '.guide', 'daemon-holder'))).toBe(false);
  });

  it('does not serve a pid recycled by some other process', async () => {
    rememberHolder(root, 57918, 27184);
    expect(await rememberedHolderServes(root, 27184, async () => '/usr/bin/vim notes.txt')).toBe(
      false,
    );
  });

  it('does not serve a holder remembered on a port the project has since moved off', async () => {
    rememberHolder(root, 57918, 27184);
    expect(await rememberedHolderServes(root, 62136, async () => line(root, 27184))).toBe(false);
  });
});
