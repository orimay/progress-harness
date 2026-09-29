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
 * Task `ix7bruuphc52lsdbp2gb`: its current note said "the work is done, just close it", but it
 * was the 8th of 8 long notes, `show` printed it last and `work` printed no notes at all — so
 * every worker obeyed the read-the-page hint above it and never reached it. These tests pin the
 * ORDER by line index, not containment.
 */

const ZERO_EMBEDDING = new Array<number>(384).fill(0);
const ROOT = mkdtempSync(join(tmpdir(), 'harness-notes-newest-first-root-'));

async function step(db: Surreal, payload: unknown): Promise<{ code: number; out: string[] }> {
  const out: string[] = [];
  const log = vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
    out.push(...args.map(a => String(a)).join(' ').split('\n'));
  });
  const code = await runStep(db, JSON.stringify(payload), ArgvKind.requests);
  log.mockRestore();
  return { code, out };
}

const at = (out: string[], needle: string): number => out.findIndex(l => l.includes(needle));

/** Eight notes, each ~600 characters: more than the brief pages' budget holds. */
const NOTES = Array.from(
  { length: 8 },
  (_, i) => `note-${i + 1} ${i === 7 ? 'CURRENT: just close it.' : 'superseded.'} ${'n'.repeat(600)}`,
);

async function seed(db: Surreal, title: string, summary = title): Promise<TaskRecord> {
  return insertTask(
    db,
    {
      title,
      summary,
      verify: 'the one criterion holds',
      acs: ['the one criterion holds'],
      dx_notes: NOTES.join('\n'),
      work_log: ['[2026-09-29T00:00:00.000Z] log-entry-1 did a thing'],
    },
    { embedding: ZERO_EMBEDDING },
  );
}

describe('notes print newest first, above the read-the-page hint', () => {
  let db: Surreal;

  beforeEach(async () => {
    process.env.GUIDE_PROJECT_ROOT = ROOT;
    ({ db } = await createMemDb());
  });

  afterEach(async () => {
    await db.close();
    vi.restoreAllMocks();
  });

  it('work page: newest note sits above the read-ask line and the work log (clamped title)', async () => {
    const task = await seed(db, `Long filing first line\n${'body '.repeat(80)}`, 'Long filing');
    const sid = shortId(task.id);
    const { code, out } = await step(db, { page: 'work', task: sid });
    expect(code).toBe(0);

    const newest = at(out, 'note-8 CURRENT');
    const readAsk = at(out, 'read ask IN FULL: {"page":"show"');
    const log = at(out, 'log-entry-1');
    expect(newest).toBeGreaterThan(-1);
    expect(readAsk).toBeGreaterThan(-1);
    expect(log).toBeGreaterThan(-1);
    expect(newest).toBeLessThan(readAsk);
    expect(newest).toBeLessThan(log);
  });

  it('work page: an unclamped title (no read-ask line) still carries the newest note above the work log', async () => {
    const task = await seed(db, 'Short title');
    const sid = shortId(task.id);
    const { code, out } = await step(db, { page: 'work', task: sid });
    expect(code).toBe(0);

    expect(at(out, 'read ask IN FULL')).toBe(-1);
    const newest = at(out, 'note-8 CURRENT');
    expect(newest).toBeGreaterThan(-1);
    expect(newest).toBeLessThan(at(out, 'log-entry-1'));
  });

  it('work page: bounds the notes — withheld count, the call that prints them, no note cut', async () => {
    const task = await seed(db, 'Short title');
    const sid = shortId(task.id);
    const { out } = await step(db, { page: 'work', task: sid });

    const header = out[at(out, 'Notes (8 live)')] ?? '';
    const shown = NOTES.filter(n => out.some(l => l.includes(n)));
    expect(shown.length).toBeGreaterThan(0);
    expect(shown.length).toBeLessThan(8);
    expect(header).toContain(`Other ${8 - shown.length} older are NOT on this page`);
    expect(header).toContain(`{"page":"show","task":"${sid}"}`);
    // Every printed note line carries its note whole; the withheld ones are absent entirely.
    for (const n of NOTES) {
      const tag = n.split(' ')[0] + ' ';
      const line = out.find(l => l.includes(tag));
      if (line !== undefined) expect(line).toContain(n);
    }
  });

  it('show page: newest note renders above every older note, and every note is there', async () => {
    const task = await seed(db, 'Short title');
    const sid = shortId(task.id);
    const { code, out } = await step(db, { page: 'show', task: sid });
    expect(code).toBe(0);

    const newest = at(out, 'note-8 CURRENT');
    expect(newest).toBeGreaterThan(-1);
    for (let i = 1; i <= 7; i++) {
      const older = at(out, `note-${i} superseded`);
      expect(older).toBeGreaterThan(newest);
    }
  });
});
