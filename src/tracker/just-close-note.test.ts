// oxlint-disable typescript/require-await -- same reason as ac-page.test.ts: the port is async.
import type { Surreal } from 'surrealdb';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ArgvKind } from './argv.ts';
import { createMemDb } from './db/engine.ts';
import { insertTask } from './db/tasks.ts';
import { shortId } from './display.ts';
import { noteDeclaresJustClose, noteHandle } from './dx-notes.ts';
import { runStep } from './step.ts';

/**
 * Task `ix7bruuphc52lsdbp2gb`: its notes said "do not investigate, just close it", but `work` and
 * `show` both led with `STEP {`, so every worker read the page first and died before closing.
 * The note texts below are the real ones (abridged where the phrasing that matters is untouched).
 */

const DX509F52 =
  'Nothing left to investigate — do not re-run the checks. This run\'s own grep already confirmed all three: src/tracker/step.ts:12649 has NEXT_DISPATCHABLE = [\'in_progress\',\'open\',\'feedback\'] (questions excluded from dispatch). The acceptance criterion is already met by existing code — just close it. Call {"page":"complete","task":"ix7bruuphc52lsdbp2gb","acknowledgeReview":true}. The task changed while in-progress so complete needs acknowledgeReview:true or it will refuse.';
const DX3F9427 =
  'Do not investigate anything. Two prior notes and this run\'s own transcript already confirmed all three checks pass: NEXT_DISPATCHABLE (step.ts:12649) excludes \'questions\'. Your first and only tool call should be: {"page":"complete","task":"ix7bruuphc52lsdbp2gb","acknowledgeReview":true}. Do not read the task page, do not re-run the grep, do not call show first.';
const DX704E26 =
  'Why a fifth run will not fix it: the last four runs each burned their whole turn reading the task page and re-running the same grep before dying, even though three notes on it already named that one call as the first and only tool call. The task page prints `STEP {"page":"work"}` and `STEP {"page":"show"}` above the notes, so a worker\'s first two actions are always the reading that the notes forbid — the instruction not to read the page only exists on the page, below the instruction to read it. Meanwhile the crash-release path re-dispatches this task on every window reload, so a kill in that 25-second window regenerates the loop forever.';
const DX052BB3 =
  'Before writing anything: this looks already done. A judge action:stop ruling parks its task on a question (onSupervisorStop in src/extension/index.ts calls {"page":"question"}), which sets task.state to the real \'questions\' value via the task_questions_state DB event (src/tracker/db/schema.ts). NEXT_DISPATCHABLE in src/tracker/step.ts:12649 is only [\'in_progress\',\'open\',\'feedback\'] — \'questions\' is excluded, so guide next never offers such a task. Do this first: park a question on a scratch task the way onSupervisorStop does ({"page":"question",...}) and confirm with your own eyes that `guide next` skips it, `guide counts` shows it under parked/questions and not open, and the webview paints the question pill, not open/in-progress. If all three hold, the acceptance criterion is already met — don\'t re-implement it, close the task with {"page":"complete"} citing these three checks as your evidence and a check command that greps for STATUS_PILL.question and NEXT_DISPATCHABLE\'s exclusion of \'questions\'. Only write new code if one of those three checks actually fails when you try it — say exactly which one and what you saw instead.';

describe('noteDeclaresJustClose', () => {
  it.each([
    ['dx509f52', DX509F52],
    ['dx3f9427', DX3F9427],
    ['dx704e26', DX704E26],
  ])('fires on note %s', (_id, text) => {
    expect(noteDeclaresJustClose(text)).toBe(true);
  });

  it('does not fire on dx052bb3, which orders checks first and a close only if they hold', () => {
    expect(noteDeclaresJustClose(DX052BB3)).toBe(false);
  });

  it('is false for a retired note, stamped or not', () => {
    const into = noteHandle('the ruling that replaced it');
    expect(noteDeclaresJustClose(`[RETIRED - superseded by ${into}] ${DX3F9427}`)).toBe(false);
    expect(
      noteDeclaresJustClose(`[RETIRED - superseded by ${into}] [agent 2026-09-28T08:00Z] ${DX3F9427}`),
    ).toBe(false);
  });

  it('reads through the author stamp of a live note', () => {
    expect(noteDeclaresJustClose(`[agent 2026-09-28T08:00Z] ${DX3F9427}`)).toBe(true);
  });
});

const ZERO_EMBEDDING = new Array<number>(384).fill(0);
const ROOT = mkdtempSync(join(tmpdir(), 'harness-just-close-note-root-'));

async function step(db: Surreal, payload: unknown): Promise<{ code: number; out: string[] }> {
  const out: string[] = [];
  const log = vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
    out.push(...args.map(a => String(a)).join(' ').split('\n'));
  });
  const code = await runStep(db, JSON.stringify(payload), ArgvKind.requests);
  log.mockRestore();
  return { code, out };
}

describe('a declaring note prints above the STEP line', () => {
  let db: Surreal;

  beforeEach(async () => {
    process.env.GUIDE_PROJECT_ROOT = ROOT;
    ({ db } = await createMemDb());
  });

  afterEach(async () => {
    await db.close();
    vi.restoreAllMocks();
  });

  async function seed(notes: string[]): Promise<string> {
    const task = await insertTask(
      db,
      {
        title: 'already done, only the close is left',
        summary: 'already done, only the close is left',
        verify: 'the one criterion holds',
        acs: ['the one criterion holds'],
        dx_notes: notes.join('\n'),
      },
      { embedding: ZERO_EMBEDDING },
    );
    return shortId(task.id);
  }

  it.each(['work', 'show'])('%s page: the note is the first line, above `STEP {`', async page => {
    const sid = await seed([DX052BB3, DX3F9427]);
    const { code, out } = await step(db, { page, task: sid });
    expect(code).toBe(0);
    expect(out[0]).toContain(`[${noteHandle(DX3F9427)}]`);
    expect(out[0]).toContain('Do not investigate anything.');
    expect(out[1]).toMatch(new RegExp(`^STEP \\{"page":"${page}"`));
  });

  it.each(['work', 'show'])('%s page: no declaring note, `STEP {` stays first', async page => {
    const sid = await seed([DX052BB3]);
    const { out } = await step(db, { page, task: sid });
    expect(out[0]).toMatch(new RegExp(`^STEP \\{"page":"${page}"`));
  });
});
