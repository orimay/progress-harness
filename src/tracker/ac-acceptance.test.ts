import type { Surreal } from 'surrealdb';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TaskRecord } from './db/schema.ts';
import { ArgvKind } from './argv.ts';
import { createMemDb } from './db/engine.ts';
import { insertTask } from './db/tasks.ts';
import { reviseRecipe } from './recipes/store.ts';
import { shortId } from './display.ts';
import { runStep } from './step.ts';

/**
 * The validator is a manual tester: each criterion it re-checks says what it exercised from the
 * user's seat and what it saw ("accepted"), by which means ("acceptedBy"), and the verdict says
 * how the delivery fulfils the originating request ("request"). Criteria a validated subtask
 * carries are not re-accepted. The builder's completion is unaffected.
 */

const ZERO_EMBEDDING = new Array<number>(384).fill(0);
const ROOT = mkdtempSync(join(tmpdir(), 'harness-ac-acceptance-root-'));
const CHECK = 'node -e "process.exit(0)"';
const WIRED = 'src/extension/index.ts activate → code under test';
const REQUEST = 'the user asked for one landed change at a time; ran the lane and saw exactly that';

async function stateOf(db: Surreal, id: TaskRecord['id']): Promise<string | undefined> {
  const [rows] = await db.query<[TaskRecord[]]>('SELECT state FROM $id', { id });
  return rows?.[0]?.state;
}

async function step(db: Surreal, payload: unknown): Promise<{ code: number; out: string }> {
  const out: string[] = [];
  const log = vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
    out.push(args.map(a => String(a)).join(' '));
  });
  const code = await runStep(db, JSON.stringify(payload), ArgvKind.requests);
  log.mockRestore();
  return { code, out: out.join('\n') };
}

const entry = (ac: number, extra: Record<string, unknown> = {}) => ({ ac, checked: CHECK, result: 'exit 0, it runs', reachedFrom: WIRED, ...extra });
const ran = { accepted: 'ran the lane from the command palette and saw one change land', acceptedBy: 'run' };

describe('the validator accepts each criterion from the user seat', () => {
  let db: Surreal;
  let task: TaskRecord;
  let sid: string;
  let savedRoot: string | undefined;

  beforeEach(async () => {
    savedRoot = process.env.GUIDE_PROJECT_ROOT;
    process.env.GUIDE_PROJECT_ROOT = ROOT;
    ({ db } = await createMemDb());
    task = await insertTask(
      db,
      { title: 'lane lands changes', summary: 'lane lands changes', verify: 'lands', acs: ['lane lands one change at a time'] },
      { embedding: ZERO_EMBEDDING },
    );
    sid = shortId(task.id);
    await reviseRecipe(db, { op: 'validate:lane', scope: ROOT, body: 'run the lane and watch one change land', expect: 0, reason: 'test guide', source: 'user' });
  });

  afterEach(async () => {
    await db.close();
    vi.restoreAllMocks();
    if (savedRoot === undefined) delete process.env.GUIDE_PROJECT_ROOT;
    else process.env.GUIDE_PROJECT_ROOT = savedRoot;
  });

  const complete = (extra: Record<string, unknown>) => step(db, { page: 'complete', task: sid, evidence: 'ran it', check: CHECK, guides: ['lane'], ...extra });

  it('leaves the builder completion unaffected', async () => {
    await complete({ acChecks: [entry(1)] });
    expect(await stateOf(db, task.id)).toBe('validating');
  });

  it('keeps the request the verdict judged against on the task', async () => {
    await complete({ acChecks: [entry(1)] });
    await complete({ acChecks: [entry(1, ran)], request: REQUEST });
    const [rows] = await db.query<[TaskRecord[]]>('SELECT verdict_request FROM $id', { id: task.id });
    expect(rows?.[0]?.verdict_request).toBe(REQUEST);
  });

  it('refuses a verdict entry with no acceptance', async () => {
    await complete({ acChecks: [entry(1)] });
    const r = await complete({ acChecks: [entry(1)], request: REQUEST });
    expect(r.out).toContain('"accepted"');
    expect(await stateOf(db, task.id)).toBe('validating');
  });

  it('refuses acceptance short of a run without saying why', async () => {
    await complete({ acChecks: [entry(1)] });
    const r = await complete({ acChecks: [entry(1, { accepted: ran.accepted, acceptedBy: 'spec' })], request: REQUEST });
    expect(r.out).toContain('"acceptedWhyNot"');
    expect(await stateOf(db, task.id)).toBe('validating');
  });

  it('refuses a run that names a test file', async () => {
    await complete({ acChecks: [entry(1)] });
    const r = await complete({
      acChecks: [entry(1, { checked: 'faketest run src/x.test.ts', accepted: ran.accepted, acceptedBy: 'run' })],
      check: 'faketest run src/x.test.ts',
      request: REQUEST,
    });
    expect(r.out).toContain('names a test file');
    expect(await stateOf(db, task.id)).toBe('validating');
  });

  it('refuses user acceptance with no answered confirm question', async () => {
    await complete({ acChecks: [entry(1)] });
    const r = await complete({
      acChecks: [entry(1, { accepted: ran.accepted, acceptedBy: 'user', acceptedWhyNot: 'only the user can judge how it reads' })],
      request: REQUEST,
    });
    expect(r.out).toContain('confirmAcs');
    expect(await stateOf(db, task.id)).toBe('validating');
  });

  it('refuses a verdict that does not say how the request is fulfilled', async () => {
    await complete({ acChecks: [entry(1)] });
    const r = await complete({ acChecks: [entry(1, ran)] });
    expect(r.out).toContain('"request"');
    expect(await stateOf(db, task.id)).toBe('validating');
  });

  // USER, 2026-11-10: every verdict follows the folder's validation guide (a "validate" recipe).
  it('refuses a verdict that names no validation guide, lists the held ones, and says how to build one', async () => {
    await complete({ acChecks: [entry(1)] });
    const r = await complete({ acChecks: [entry(1, ran)], request: REQUEST, guides: undefined });
    expect(r.out).toContain('names no validation guide');
    expect(r.out).toContain('lane — run the lane and watch one change land');
    expect(r.out).toContain('"op":"validate:<use case>"');
    expect(r.out).toContain('ask the user');
    expect(await stateOf(db, task.id)).toBe('validating');
  });

  it('refuses a use case no guide covers', async () => {
    await complete({ acChecks: [entry(1)] });
    const r = await complete({ acChecks: [entry(1, ran)], request: REQUEST, guides: ['lane', 'panel'] });
    expect(r.out).toContain('no validation guide for "panel"');
    expect(await stateOf(db, task.id)).toBe('validating');
  });

  it('passes a verdict accepted by a run against the request', async () => {
    await complete({ acChecks: [entry(1)] });
    const r = await complete({ acChecks: [entry(1, ran)], request: REQUEST });
    expect(r.out).not.toContain('"accepted"');
    expect(await stateOf(db, task.id)).toBe('done');
  });

  it('does not re-accept a criterion a validated subtask carries', async () => {
    const parent = await insertTask(
      db,
      { title: 'both parts', summary: 'both parts', verify: 'both', acs: ['child part works', 'glue works'] },
      { embedding: ZERO_EMBEDDING },
    );
    const child = await insertTask(db, { title: 'child part', summary: 'child part', verify: 'child', parent: parent.id }, { embedding: ZERO_EMBEDDING });
    const kid = shortId(child.id);
    const psid = shortId(parent.id);
    await step(db, { page: 'complete', task: kid, evidence: 'built', check: CHECK, guides: ['lane'], acChecks: [entry(1)] });
    await step(db, { page: 'complete', task: kid, evidence: 're-ran', check: CHECK, guides: ['lane'], acChecks: [entry(1, ran)], request: REQUEST });
    expect(await stateOf(db, child.id)).toBe('done');
    await step(db, { page: 'complete', task: psid, evidence: 'glued', check: CHECK, guides: ['lane'], acChecks: [entry(2)], acCoverage: [{ ac: 1, subtask: kid }] });
    await step(db, { page: 'complete', task: psid, evidence: 're-ran glue', check: CHECK, guides: ['lane'], acChecks: [entry(2, ran)], request: REQUEST });
    expect(await stateOf(db, parent.id)).toBe('done');
  });
});
