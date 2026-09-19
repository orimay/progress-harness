import type { Surreal } from 'surrealdb';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { insertTask } from '../tracker/db/tasks.ts';
import { connectGuide, disposeGuide, getBoardData, setGuideRuntime } from './guide.ts';

/**
 * A BOARD WITH NOTHING ON IT IS TWO DIFFERENT THINGS, AND ONLY ONE OF THEM IS TRUE.
 *
 * The user's report: "time to time Progress Harness loses all the work we have. Shows no tasks,
 * shows agents don't work on anything. I need to switch to another .guide folder and back, then it
 * picks up the correct state." Reproduced twice in `.guide/harness.log` on 2026-09-19, and both
 * times 59 minutes after the window activated — the lifetime of the root session SurrealDB mints
 * at `signin`. Once it lapses the socket stays up, the driver stays `connected`, and every read
 * answers with EMPTY SETS AND NO ERROR, because no table here defines PERMISSIONS. So the rows
 * cannot tell the board which of the two it is looking at.
 *
 * `INFO FOR DB` can: root gets the definitions, anything else is refused (measured against the
 * live daemon on 27184). These cases are about `getBoardData` asking it — only when the board came
 * back blank, so a tracker with work in it never pays for the question — and reading again on the
 * replacement connection rather than painting the blank.
 */

/** Fixed zero vector on the schema's 384 dimensions — keeps these cases off the real embedder. */
const NO_EMBED = { embedding: Array.from({ length: 384 }, () => 0) };

let root: string;
let db: Surreal;
let previousEngine: string | undefined;
/** Every statement the shared client was asked for, so the probe is observable at all. */
let asked: string[] = [];

/** Record what this client is asked, and optionally refuse `INFO FOR DB` as a lapsed session does. */
function watchQueries(client: Surreal, opts: { refuseInfo: boolean }): void {
  const original = client.query.bind(client) as Surreal['query'];
  Object.defineProperty(client, 'query', {
    configurable: true,
    value: (sql: string, ...rest: unknown[]) => {
      asked.push(sql);
      if (opts.refuseInfo && sql === 'INFO FOR DB')
        return Promise.reject(new Error('IAM error: Not enough permissions'));
      return (original as (...a: unknown[]) => unknown)(sql, ...rest);
    },
  });
}

beforeEach(async () => {
  previousEngine = process.env.GUIDE_ENGINE;
  process.env.GUIDE_ENGINE = 'mem';
  root = mkdtempSync(join(tmpdir(), 'harness-blank-probe-'));
  asked = [];
  setGuideRuntime(root);
  db = await connectGuide();
});

afterEach(() => {
  disposeGuide();
  if (previousEngine === undefined) delete process.env.GUIDE_ENGINE;
  else process.env.GUIDE_ENGINE = previousEngine;
  rmSync(root, { force: true, recursive: true });
});

describe('a blank board is checked before it is painted', () => {
  it('asks the one question a lapsed session cannot answer', async () => {
    watchQueries(db, { refuseInfo: false });

    const board = await getBoardData();

    expect(board.tasks).toEqual([]);
    expect(asked).toContain('INFO FOR DB');
    // The session IS root here, so the blank is the truth and the board says so — no error, and
    // the counts are read rather than unknown.
    expect(board.error ?? null).toBeNull();
    expect(board.counts?.remaining).toBe(0);
  });

  it('does not ask when the tracker has work in it — the question costs a query', async () => {
    await insertTask(db, { summary: 'real work', title: 'a task the board can see' }, NO_EMBED);
    watchQueries(db, { refuseInfo: false });

    const board = await getBoardData();

    expect(board.tasks.map(t => t.ask)).toContain('a task the board can see');
    expect(asked).not.toContain('INFO FOR DB');
  });

  it('replaces a connection that fails the check and reads again on the new one', async () => {
    watchQueries(db, { refuseInfo: true });

    const board = await getBoardData();

    // The failing probe is what proves this went down the recovery path rather than simply
    // painting a blank tracker.
    expect(asked).toContain('INFO FOR DB');
    // THE WHOLE POINT: the client the board reads through is no longer the blinded one. Before
    // this, the cached client was handed out unchanged until `setGuideRuntime` threw it away —
    // i.e. until the user switched `.guide` folders and back.
    expect(await connectGuide()).not.toBe(db);
    // And the read that answered is a real one off the replacement, not an error surface.
    expect(board.error ?? null).toBeNull();
    expect(board.counts?.remaining).toBe(0);
  });
});
