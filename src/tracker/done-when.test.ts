// oxlint-disable typescript/require-await -- same reason as ac-page.test.ts: the port is async.
import type { Surreal } from 'surrealdb';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ArgvKind } from './argv.ts';
import { createMemDb } from './db/engine.ts';
import { getTask, insertTask, getChildren } from './db/tasks.ts';
import { shortId } from './display.ts';
import { splitDoneWhen } from './done-when.ts';
import { runStep } from './step.ts';

/**
 * A done-when naming several outcomes is several criteria, not one bundled criterion
 * (task dsqh5mmbzbwalph839zs: five outcomes, `Criteria (1)`).
 */

const ZERO_EMBEDDING = new Array<number>(384).fill(0);
const ROOT = mkdtempSync(join(tmpdir(), 'harness-done-when-root-'));

const MULTI =
  'Unit tests cover add (existing `.guide` imported, missing `.guide` created; already-open folder just activated), close, rename; ' +
  'the snapshot shows working/question status for a background tab; `npm run typecheck; npm test` pass; `npm run build` has been run.';

async function step(db: Surreal, payload: unknown): Promise<{ code: number; out: string }> {
  const out: string[] = [];
  const log = vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
    out.push(args.map(a => String(a)).join(' '));
  });
  const code = await runStep(db, JSON.stringify(payload), ArgvKind.requests);
  log.mockRestore();
  return { code, out: out.join('\n') };
}

describe('splitDoneWhen', () => {
  it('splits on top-level ";" only — not inside parentheses or backticks', () => {
    expect(splitDoneWhen(MULTI)).toEqual([
      'Unit tests cover add (existing `.guide` imported, missing `.guide` created; already-open folder just activated), close, rename',
      'the snapshot shows working/question status for a background tab',
      '`npm run typecheck; npm test` pass',
      '`npm run build` has been run.',
    ]);
  });

  it('keeps a single-outcome done-when whole and drops empty clauses', () => {
    expect(splitDoneWhen('the page renders')).toEqual(['the page renders']);
    expect(splitDoneWhen(' a ; ; b ;')).toEqual(['a', 'b']);
    expect(splitDoneWhen('')).toEqual([]);
  });
});

describe('criteria from a multi-part done-when', () => {
  let db: Surreal;

  beforeEach(async () => {
    process.env.GUIDE_PROJECT_ROOT = ROOT;
    ({ db } = await createMemDb());
  });

  afterEach(async () => {
    await db.close();
    vi.restoreAllMocks();
  });

  const seed = (verify: string) =>
    insertTask(db, { title: 'A task', summary: 'A task', verify }, { embedding: ZERO_EMBEDDING });

  it('a task with no stored ACs is judged against one criterion per done-when clause', async () => {
    const task = await seed(MULTI);
    const { out } = await step(db, { page: 'show', task: shortId(task.id) });
    expect(out).toContain('Criteria (4)');
    expect(out).toContain('  2. done-when: the snapshot shows working/question status for a background tab');
  });

  it('extend records each done-when clause as its own criterion on the child', async () => {
    const parent = await seed('its children are done');
    await step(db, { page: 'extend', task: shortId(parent.id), ask: 'the piece', verify: MULTI });
    const [child] = await getChildren(db, parent.id);
    expect(child?.acs).toHaveLength(4);
    expect(child?.acs?.[3]).toBe('`npm run build` has been run.');
  });

  it('extend keeps explicit "acs" over the split, and stores none for a one-outcome done-when', async () => {
    const parent = await seed('its children are done');
    const sid = shortId(parent.id);
    await step(db, { page: 'extend', task: sid, ask: 'explicit', verify: MULTI, acs: ['one', 'two'] });
    await step(db, { page: 'extend', task: sid, ask: 'single', verify: 'the page renders' });
    const children = await getChildren(db, parent.id);
    const byTitle = new Map(children.map(c => [c.title, c]));
    expect(byTitle.get('explicit')?.acs).toEqual(['one', 'two']);
    const single = await getTask(db, byTitle.get('single')!.id);
    expect(single?.acs ?? []).toEqual([]);
  });
});
