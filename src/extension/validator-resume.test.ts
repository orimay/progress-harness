import type { Surreal } from 'surrealdb';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ArgvKind } from '../tracker/argv.ts';
import { createMemDb } from '../tracker/db/engine.ts';
import { insertTask } from '../tracker/db/tasks.ts';
import { shortId } from '../tracker/display.ts';
import { runStep } from '../tracker/step.ts';
import { validatorResumePart } from './validator-resume.ts';

/**
 * A VALIDATOR CAPPED MID-RUN HANDS ITS PASS ON (task 7eq0bae6scx0cuuzdpqo). Measured in the 10h
 * audit of 2026-10-18: three opencode validators ran out of budget mid-run and the fallback model
 * redid each pass from zero — 25% of all opencode validator tokens. The validator's progress lines
 * are already marked `[validator]` in the log; the fallback's brief now carries them.
 */
const harness = readFileSync(join(import.meta.dirname, 'harness.ts'), 'utf8');
const ZERO_EMBEDDING = new Array<number>(384).fill(0);
const ROOT = mkdtempSync(join(tmpdir(), 'harness-validator-resume-'));

async function step(db: Surreal, payload: unknown): Promise<{ code: number; out: string }> {
  const out: string[] = [];
  const log = vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
    out.push(args.map(a => String(a)).join(' '));
  });
  const code = await runStep(db, JSON.stringify(payload), ArgvKind.requests);
  log.mockRestore();
  return { code, out: out.join('\n') };
}

/** The progress page's full log, cut where `readFullLog` in `harness.ts` cuts it. */
async function fullLog(db: Surreal, sid: string): Promise<string> {
  const { out } = await step(db, { page: 'progress', task: sid });
  const at = out.indexOf('Work log so far');
  return at === -1 ? '' : out.slice(at).trim();
}

describe('the fallback validator brief', () => {
  let db: Surreal;
  let savedRoot: string | undefined;

  beforeEach(async () => {
    savedRoot = process.env.GUIDE_PROJECT_ROOT;
    process.env.GUIDE_PROJECT_ROOT = ROOT;
    ({ db } = await createMemDb());
  });

  afterEach(async () => {
    await db.close();
    vi.restoreAllMocks();
    if (savedRoot === undefined) delete process.env.GUIDE_PROJECT_ROOT;
    else process.env.GUIDE_PROJECT_ROOT = savedRoot;
  });

  async function task(): Promise<{ id: unknown; sid: string }> {
    const t = await insertTask(
      db,
      { title: 'validated work', summary: 'validated work', acs: ['first', 'second'], state: 'in_progress' },
      { embedding: ZERO_EMBEDDING },
    );
    return { id: t.id, sid: shortId(t.id) };
  }

  it('carries what the capped validator checked, and asks only for what is left', async () => {
    const { id, sid } = await task();
    expect((await step(db, { page: 'progress', task: sid, text: 'worker built the feature' })).code).toBe(0);
    await db.query("UPDATE $id SET state = 'validating'", { id });
    expect(
      (await step(db, { page: 'progress', task: sid, text: '[finding] AC1 re-ran unit suite: 41 of 41 passed' })).code,
    ).toBe(0);

    const part = validatorResumePart(await fullLog(db, sid));
    expect(part).toContain('AC1 re-ran unit suite: 41 of 41 passed');
    expect(part).toMatch(/check ONLY what is left/i);
    // The worker's own lines stay on the start page: they are a map, not a validator's proof.
    expect(part).not.toContain('worker built the feature');
  });

  it('adds nothing when no validator ran before', async () => {
    const { sid } = await task();
    await step(db, { page: 'progress', task: sid, text: 'worker built the feature' });
    expect(validatorResumePart(await fullLog(db, sid))).toBe('');
    expect(validatorResumePart('')).toBe('');
  });

  it('does not take a worker line that merely mentions a validator', () => {
    const log = [
      'Work log so far (1 entry):',
      '  [2026-10-18T01:00:00.000Z] fixed what the [validator] rejected last time',
    ].join('\n');
    expect(validatorResumePart(log)).toBe('');
  });

  it('is what the validate brief carries', () => {
    expect(harness).toContain('validatorResumePart(');
    expect(harness).toMatch(/role === 'validate'[\s\S]{0,80}readFullLog\(root, taskId\)/);
  });
});
