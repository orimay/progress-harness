import type { Surreal } from 'surrealdb';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ArgvKind } from './argv.ts';
import { createMemDb } from './db/engine.ts';
import { runStep } from './step.ts';

/**
 * Task 5xkhi46qxg21rv9ob779: `{"page":"note","noteId":"<id>"}` on an ANSWERED note replied "Add
 * answer", so nobody could read the answer back, and a second answer was refused as "already
 * answered", so a wrong one could not be corrected.
 */

const ROOT = mkdtempSync(join(tmpdir(), 'harness-note-read-root-'));

async function step(db: Surreal, payload: unknown): Promise<{ code: number; out: string }> {
  const out: string[] = [];
  const log = vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
    out.push(args.map(a => String(a)).join(' '));
  });
  try {
    const code = await runStep(db, JSON.stringify(payload), ArgvKind.requests);
    return { code, out: out.join('\n') };
  } finally {
    log.mockRestore();
  }
}

/** Parks a note and returns its short id, as printed by the page. */
async function park(db: Surreal, payload: Record<string, unknown>): Promise<string> {
  const { code, out } = await step(db, { page: 'note', ...payload });
  expect(code).toBe(0);
  const id = /\bn[0-9a-z]{6}\b/.exec(out)?.[0];
  expect(id).toBeDefined();
  return id as string;
}

describe('note page reads and corrects an answered note', () => {
  let db: Surreal;
  let prevRoot: string | undefined;

  beforeEach(async () => {
    prevRoot = process.env.GUIDE_PROJECT_ROOT;
    process.env.GUIDE_PROJECT_ROOT = ROOT;
    ({ db } = await createMemDb());
  });

  afterEach(async () => {
    await db.close();
    vi.restoreAllMocks();
    if (prevRoot === undefined) delete process.env.GUIDE_PROJECT_ROOT;
    else process.env.GUIDE_PROJECT_ROOT = prevRoot;
  });

  it('noteId of an answered note prints its full answer, not "Add answer"', async () => {
    const id = await park(db, { ask: 'What did the audit find?', answer: 'Report line 1\nLane table: task 61%' });
    const { code, out } = await step(db, { page: 'note', noteId: id });
    expect(code).toBe(0);
    expect(out).toContain('What did the audit find?');
    expect(out).toContain('Report line 1\nLane table: task 61%');
    expect(out).not.toContain('Add "answer"');
  });

  it('noteId of a pending note still asks for an answer', async () => {
    const id = await park(db, { ask: 'Why is X slow?' });
    const { code, out } = await step(db, { page: 'note', noteId: id });
    expect(code).toBe(0);
    expect(out).toContain('Add "answer"');
  });

  it('a second answer replaces the first, and reading back shows only the new one', async () => {
    const id = await park(db, { ask: 'Which lane costs most?', answer: 'triage' });
    const fix = await step(db, { page: 'note', noteId: id, answer: 'task lane' });
    expect(fix.code).toBe(0);
    const { out } = await step(db, { page: 'note', noteId: id });
    expect(out).toContain('task lane');
    expect(out).not.toContain('triage');
  });

  it('a corrected note that was acknowledged returns to the board', async () => {
    const id = await park(db, { ask: 'Is Y done?', answer: 'yes' });
    expect((await step(db, { page: 'note', noteId: id, acknowledge: true })).code).toBe(0);
    expect((await step(db, { page: 'note', noteId: id, answer: 'no, half' })).code).toBe(0);
    const board = await step(db, { page: 'note' });
    expect(board.out).toContain(`[${id}] Is Y done?`);
  });

  it('an empty correction is not taken as a replacement', async () => {
    const id = await park(db, { ask: 'Is Z on?', answer: 'on' });
    await step(db, { page: 'note', noteId: id, answer: '   ' });
    const { out } = await step(db, { page: 'note', noteId: id });
    expect(out).toContain('on');
  });

  it('an unknown noteId is refused', async () => {
    const { code } = await step(db, { page: 'note', noteId: 'nzzzzzz', answer: 'x' });
    expect(code).toBe(1);
  });
});
