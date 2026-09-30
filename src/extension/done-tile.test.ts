import type { Surreal } from 'surrealdb';
import { readFileSync } from 'node:fs';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createMemDb } from '../tracker/db/engine.ts';
import { counts, insertTask } from '../tracker/db/tasks.ts';

/**
 * THE "Finished here" TILE, from the tracker row that feeds it to the board that paints it.
 *
 * USER REPORT, 2026-09-17: "52 Ready to work tasks for the whole day, even though active task
 * switches". The backlog figure was true and the throughput figure beside it was a hard-coded `0`
 * (`doneToday: 0`, written straight into every snapshot), so the one number that could have shown
 * the day's ten completions never moved and the board read as a stalled machine.
 *
 * USER RULING, same day: "we can count tasks along with activity, until window reloaded" — so the
 * tile is SESSION-scoped, not a midnight-to-midnight tally. The arithmetic lives in `activity.ts`
 * and is pinned in `activity.test.ts`; what is pinned here is the wiring: the tracker reports the
 * all-time `done` total, and the host feeds that total in rather than writing a literal again.
 */

const ZERO_EMBEDDING = new Array<number>(384).fill(0);
const ROOT = mkdtempSync(join(tmpdir(), 'harness-done-tile-'));

describe('the tracker reports the total the tile is derived from', () => {
  let db: Surreal;

  beforeEach(async () => {
    process.env.GUIDE_PROJECT_ROOT = ROOT;
    ({ db } = await createMemDb());
  });

  afterEach(async () => {
    await db.close();
  });

  it('tallies finished tasks apart from the ones still in the pool', async () => {
    for (const title of ['one', 'two', 'three']) {
      const task = await insertTask(
        db,
        { title, summary: title, verify: 'the suite is green' },
        { embedding: ZERO_EMBEDDING },
      );
      if (title !== 'three') await db.query('UPDATE $id SET state = "done"', { id: task.id });
    }
    const tally = await counts(db);
    expect(tally.done).toBe(2);
    expect(tally.open).toBe(1);
  });
});

describe('the host feeds that total to the board', () => {
  const host = readFileSync(join(import.meta.dirname, 'index.ts'), 'utf8');

  it('no longer writes the figure as a literal zero', () => {
    expect(host).not.toContain('doneToday');
    expect(host).not.toMatch(/doneSession: 0\b/);
  });

  it('feeds the all-time total in and paints what this session witnessed', () => {
    expect(host).toContain('s.activity.noteDoneTotal(counts.done)');
    expect(host).toContain('doneSession: s.activity.doneThisSession()');
  });

  it('carries the total across the tracker runtime that reads it', () => {
    const runtime = readFileSync(join(import.meta.dirname, '..', 'tracker', 'runtime.ts'), 'utf8');
    expect(runtime).toContain('done: c.done');
  });
});

describe('the board asks "how much is there" before "what is running"', () => {
  // USER, 2026-09-17: "move 'tasks in this folder' above 'right now'". The counts are the state the
  // lanes act on, so they come first; a test pins the order because it is a deliberate reading
  // order, not a layout accident.
  const tab = readFileSync(
    join(import.meta.dirname, '..', 'webview', 'components', 'BoardTab.vue'),
    'utf8',
  );

  it('paints the counts above the lane panel', () => {
    expect(tab.indexOf('<CountsGrid')).toBeGreaterThan(-1);
    expect(tab.indexOf('<CountsGrid')).toBeLessThan(tab.indexOf('<RightNowPanel'));
  });

  // USER, 2026-10-02: Flow replaces the `Tasks in this folder` tiles, in their place.
  it('paints the Flow graph first, and no task-split tiles', () => {
    expect(tab.indexOf('<FlowTab')).toBeGreaterThan(-1);
    expect(tab.indexOf('<FlowTab')).toBeLessThan(tab.indexOf('<CountsGrid'));
    const grid = readFileSync(
      join(import.meta.dirname, '..', 'webview', 'components', 'CountsGrid.vue'),
      'utf8',
    );
    expect(grid).toContain("COUNT_GROUPS.filter(g => g.key !== 'work')");
  });
});
