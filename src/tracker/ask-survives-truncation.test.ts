// oxlint-disable typescript/require-await -- same reason as ac-page.test.ts: the port is async.
import type { Surreal } from 'surrealdb';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TaskRecord } from './db/schema.ts';
import { ArgvKind } from './argv.ts';
import { createMemDb } from './db/engine.ts';
import { insertTask } from './db/tasks.ts';
import { shortId } from './display.ts';
import { runStep } from './step.ts';

/**
 * THE INCIDENT THIS PINS (2026-09-21/22, task:mycrl1e7zepxze9e7ggz).
 *
 * Two consecutive workers spent their whole turn budget on that task writing plans and produced no
 * diff at all. Both reported the same thing in their own words — "the task page came back empty" —
 * and neither was wrong: the record held a title, a done-when, two criteria and 44 work-log
 * entries the whole time.
 *
 * `start` printed the work log UNBOUNDED before it reached the ask, which lived at the very end
 * inside `subagentDispatchBlock`. Measured on the real CLI before the fix: a 72,828-byte page whose
 * first ask line began at byte 35,116. Agent harnesses cap how much of a command's stdout they hand
 * back — anything over a couple of KB arrives as a head-of-output preview — so the whole ask fell
 * off the end, every time, and a worker that cannot see its own ask has no way to tell that from a
 * task that is genuinely empty. Its one visible failure mode is looking lazy.
 *
 * So the invariant is positional, and it is the only kind that survives a limit the tracker cannot
 * see: THE ASK IS AT THE HEAD OF THE PAGE. These tests hold a page's ask inside a preview budget
 * far smaller than any real cap, with a work log far larger than the one that caused the incident.
 *
 * The second half is the message: a task that really has no ask says so, in as many words, with
 * one named move — rather than leaving the worker to infer it from silence.
 */

const ZERO_EMBEDDING = new Array<number>(384).fill(0);

/** Deliberately smaller than any real harness cap: an invariant that only holds at 2 KB is an
 *  invariant that fails the next time somebody adds a line above the ask. */
const PREVIEW_BUDGET = 1_500;

const ROOT = mkdtempSync(join(tmpdir(), 'harness-ask-first-root-'));

/** Run one step and return its exit code plus every line printed to stdout. */
async function step(db: Surreal, payload: unknown): Promise<{ code: number; out: string[] }> {
  const out: string[] = [];
  const log = vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
    out.push(args.map(a => String(a)).join(' '));
  });
  const code = await runStep(db, JSON.stringify(payload), ArgvKind.requests);
  log.mockRestore();
  return { code, out };
}

/** The head of a page, as a truncating caller would hand it over. */
function preview(out: string[], budget = PREVIEW_BUDGET): string {
  return out.join('\n').slice(0, budget);
}

/** The shape of the task that caused the incident: a real ask behind a long work log. */
async function seedBuriedAsk(db: Surreal): Promise<TaskRecord> {
  return insertTask(
    db,
    {
      title: 'Run an automated accessibility (axe) pass across the web app and fix what it finds',
      summary: 'Run automated axe accessibility audit, fix findings',
      verify: 'Storybook axe run reports zero critical or serious violations',
      acs: ['axe reports no critical or serious violation, or each one is documented as accepted'],
      // 60 entries of 800 characters — ~48 KB, comfortably past the 44 entries of the real case.
      work_log: Array.from(
        { length: 60 },
        (_, i) => `[2026-09-2${i % 10}T00:00:00.000Z] entry ${i + 1}: ${'w'.repeat(800)}`,
      ),
    },
    { embedding: ZERO_EMBEDDING },
  );
}

describe('the ask survives a truncated page', () => {
  let db: Surreal;

  beforeEach(async () => {
    process.env.GUIDE_PROJECT_ROOT = ROOT;
    ({ db } = await createMemDb());
  });

  afterEach(async () => {
    await db.close();
    vi.restoreAllMocks();
  });

  it('start puts the title, done-when and criteria inside the first 1.5KB of a page with a 60-entry work log', async () => {
    const task = await seedBuriedAsk(db);
    const sid = shortId(task.id);

    const { code, out } = await step(db, { page: 'start', task: sid });
    expect(code).toBe(0);

    const head = preview(out);
    expect(head).toContain('Run automated axe accessibility audit, fix findings');
    expect(head).toContain('Storybook axe run reports zero critical or serious violations');
    expect(head).toContain('Acceptance criteria (1):');
    expect(head).toContain(
      'axe reports no critical or serious violation, or each one is documented as accepted',
    );
  });

  it('work — the resume door — puts the criteria inside the same budget', async () => {
    const task = await seedBuriedAsk(db);
    const sid = shortId(task.id);
    await step(db, { page: 'start', task: sid });

    const { code, out } = await step(db, { page: 'work', task: sid });
    expect(code).toBe(0);

    const head = preview(out);
    expect(head).toContain('Acceptance criteria (1):');
    expect(head).toContain(
      'axe reports no critical or serious violation, or each one is documented as accepted',
    );
  });

  it('withholds the older work-log entries and names the page that still prints them whole', async () => {
    const task = await seedBuriedAsk(db);
    const sid = shortId(task.id);

    const { out } = await step(db, { page: 'start', task: sid });
    const page = out.join('\n');

    // The count is never hidden — a bounded log that under-reports its own size would be a worse
    // lie than the dump it replaces.
    expect(page).toContain('Work log (60 entries');
    expect(page).toContain('are NOT on this page');
    expect(page).toContain(`{"page":"progress","task":"${sid}"}`);
    // Newest kept, oldest withheld: a resume continues from the tail.
    expect(page).toContain('entry 60:');
    expect(page).not.toContain('entry 1:');

    // …and the page it names really does print the log entire, so the named move is not a dead end.
    const full = await step(db, { page: 'progress', task: sid });
    expect(full.out.join('\n')).toContain('entry 1:');
  });

  it('short work logs are still shown whole, with no withheld notice', async () => {
    const task = await insertTask(
      db,
      {
        title: 'a task with a short log',
        summary: 'a task with a short log',
        verify: 'it renders',
        work_log: ['[2026-09-22T00:00:00.000Z] did the first thing'],
      },
      { embedding: ZERO_EMBEDDING },
    );

    const { out } = await step(db, { page: 'start', task: shortId(task.id) });
    const page = out.join('\n');
    expect(page).toContain('Work log (1 entry — real, not reconstructed), oldest first:');
    expect(page).toContain('did the first thing');
    expect(page).not.toContain('are NOT on this page');
  });
});

describe('a task with no readable ask says so', () => {
  let db: Surreal;

  beforeEach(async () => {
    process.env.GUIDE_PROJECT_ROOT = ROOT;
    ({ db } = await createMemDb());
  });

  afterEach(async () => {
    await db.close();
    vi.restoreAllMocks();
  });

  /** Title, summary, done-when and criteria all blank — the state both workers believed they were
   *  looking at. Seeded directly, because no capture path will file one. */
  async function seedEmptyAsk(db: Surreal): Promise<TaskRecord> {
    return insertTask(db, { title: '   ', summary: '   ' }, { embedding: ZERO_EMBEDDING });
  }

  it('start refuses it by name, rather than falling through to the narrower no-done-when prompt', async () => {
    const task = await seedEmptyAsk(db);
    const sid = shortId(task.id);

    const { code, out } = await step(db, { page: 'start', task: sid });
    const page = out.join('\n');

    expect(code).toBe(1);
    expect(page).toContain('HAS NO READABLE ASK');
    // One named move, and it is the one that reaches a human.
    expect(page).toContain(`{"page":"question","task":"${sid}"`);
    // NOT the generic done-when prompt: that reads as an ordinary task missing one field, which is
    // exactly the misreading this refusal exists to stop.
    expect(page).not.toContain('has NO verify criterion');
  });

  it('work refuses it the same way, so the resume door cannot be the silent one', async () => {
    const task = await seedEmptyAsk(db);
    const sid = shortId(task.id);

    const { code, out } = await step(db, { page: 'work', task: sid });
    expect(code).toBe(1);
    expect(out.join('\n')).toContain('HAS NO READABLE ASK');
  });
});
