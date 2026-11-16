import type { Surreal } from 'surrealdb';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TaskRecord } from './db/schema.ts';
import { ArgvKind } from './argv.ts';
import { createMemDb } from './db/engine.ts';
import { insertTask } from './db/tasks.ts';
import { shortId } from './display.ts';
import { reviseRecipe } from './recipes/store.ts';
import { runStep } from './step.ts';

/**
 * The validator is a manual tester: each criterion it re-checks says what it exercised from the
 * user's seat and what it saw ("accepted"), by which means ("acceptedBy"), and the verdict says
 * how the delivery fulfils the originating request ("request"). Criteria a validated subtask
 * carries are not re-accepted. The builder's completion is unaffected.
 */

const ZERO_EMBEDDING = new Array<number>(384).fill(0);
const ROOT = mkdtempSync(join(tmpdir(), 'harness-ac-acceptance-root-'));
for (const f of ['src/lane.ts', 'src/lane.test.ts', 'docs/lane.md', 'tools/sweep.ts']) {
  mkdirSync(join(ROOT, f, '..'), { recursive: true });
  writeFileSync(join(ROOT, f), '');
}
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

const entry = (ac: number, extra: Record<string, unknown> = {}) => ({
  ac,
  checked: CHECK,
  result: 'exit 0, it runs',
  reachedFrom: WIRED,
  ...extra,
});
const ran = {
  accepted: 'ran the lane from the command palette and saw one change land',
  acceptedBy: 'run',
};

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
      {
        title: 'lane lands changes',
        summary: 'lane lands changes',
        verify: 'lands',
        acs: ['lane lands one change at a time'],
      },
      { embedding: ZERO_EMBEDDING },
    );
    sid = shortId(task.id);
    await reviseRecipe(db, {
      op: 'guide:lane',
      scope: ROOT,
      body: {
        paths: ['src'],
        carveOut: false,
        steps:
          'Start: fresh temp project. Drive: run the lane like the user does, from the command palette. Outcome: one change lands, board shows it. Pass: exactly one change. Fail: none or many. Traps: stale daemon. Fallback: walk stories through code, check edge tests.',
      },
      expect: 0,
      reason: 'test guide',
      source: 'user',
    });
  });

  afterEach(async () => {
    await db.close();
    vi.restoreAllMocks();
    if (savedRoot === undefined) delete process.env.GUIDE_PROJECT_ROOT;
    else process.env.GUIDE_PROJECT_ROOT = savedRoot;
  });

  const complete = (extra: Record<string, unknown>) =>
    step(db, {
      page: 'complete',
      task: sid,
      evidence: 'ran it',
      check: CHECK,
      guides: ['lane'],
      files: [],
      ...extra,
    });

  it('leaves the builder completion unaffected', async () => {
    await complete({ acChecks: [entry(1)] });
    expect(await stateOf(db, task.id)).toBe('validating');
  });

  it('keeps the request the verdict judged against on the task', async () => {
    await complete({ acChecks: [entry(1)] });
    await complete({ acChecks: [entry(1, ran)], request: REQUEST });
    const [rows] = await db.query<[TaskRecord[]]>('SELECT verdict_request FROM $id', {
      id: task.id,
    });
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
    const r = await complete({
      acChecks: [entry(1, { accepted: ran.accepted, acceptedBy: 'spec' })],
      request: REQUEST,
    });
    expect(r.out).toContain('"acceptedWhyNot"');
    expect(await stateOf(db, task.id)).toBe('validating');
  });

  it('refuses a run that names a test file', async () => {
    await complete({ acChecks: [entry(1)] });
    const r = await complete({
      acChecks: [
        entry(1, {
          checked: 'faketest run src/x.test.ts',
          accepted: ran.accepted,
          acceptedBy: 'run',
        }),
      ],
      check: 'faketest run src/x.test.ts',
      request: REQUEST,
    });
    expect(r.out).toContain('names a test file');
    expect(await stateOf(db, task.id)).toBe('validating');
  });

  it('refuses user acceptance with no answered confirm question', async () => {
    await complete({ acChecks: [entry(1)] });
    const r = await complete({
      acChecks: [
        entry(1, {
          accepted: ran.accepted,
          acceptedBy: 'user',
          acceptedWhyNot: 'only the user can judge how it reads',
        }),
      ],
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

  // USER, 2026-11-11: builder names the files it changed; "files":[] says outright it changed none.
  it('refuses a builder completion that does not say which files it changed', async () => {
    const r = await complete({ acChecks: [entry(1)], files: undefined });
    expect(r.out).toContain('"files"');
    expect(r.out).toContain('"files":[]');
    expect(await stateOf(db, task.id)).not.toBe('validating');
  });

  // USER, 2026-11-11: every changed file (bar tests and docs) is covered by a guide the verdict names.
  it('refuses a verdict that skips the guide covering a changed file, and lists files no guide covers', async () => {
    await complete({
      acChecks: [entry(1)],
      files: ['src/lane.ts', 'src/lane.test.ts', 'docs/lane.md', 'tools/sweep.ts'],
    });
    const r = await complete({ acChecks: [entry(1, ran)], request: REQUEST, guides: [] });
    expect(r.out).toContain('src/lane.ts → "lane"');
    expect(r.out).toContain('NO guide covers:\n  tools/sweep.ts');
    expect(r.out).toContain('Not named in "guides": "lane"');
    expect(r.out).not.toContain('lane.test.ts');
    expect(r.out).not.toContain('docs/lane.md');
    expect(await stateOf(db, task.id)).toBe('validating');
  });

  it('keeps only the files of the last send, not those of a refused one', async () => {
    const refused = await complete({
      acChecks: [entry(1)],
      check: 'node -e "process.exit(1)"',
      files: ['src/lane.ts', 'tools/sweep.ts'],
    });
    expect(await stateOf(db, task.id)).not.toBe('validating');
    expect(refused.code).not.toBe(0);
    await complete({ acChecks: [entry(1)], files: ['src/lane.ts'] });
    expect(await stateOf(db, task.id)).toBe('validating');
    const r = await complete({ acChecks: [entry(1, ran)], request: REQUEST, guides: [] });
    expect(r.out).toContain('src/lane.ts → "lane"');
    expect(r.out).not.toContain('tools/sweep.ts');
  });

  it('refuses a file that is neither in the tree nor changed since claim', async () => {
    const r = await complete({ acChecks: [entry(1)], files: ['src/lane.ts', 'nope/ghost.ts'] });
    expect(r.out).toContain('nope/ghost.ts');
    expect(await stateOf(db, task.id)).not.toBe('validating');
  });

  // A parallel lane runs in its own space (the worker's cwd); a file it created exists only there.
  it('accepts a file new in the lane space, still refuses one that exists nowhere', async () => {
    const lane = mkdtempSync(join(tmpdir(), 'harness-ac-acceptance-lane-'));
    mkdirSync(join(lane, 'src'), { recursive: true });
    writeFileSync(join(lane, 'src/fresh.ts'), '');
    const cwd = vi.spyOn(process, 'cwd').mockReturnValue(lane);
    const refused = await complete({ acChecks: [entry(1)], files: ['src/fresh.ts', 'nope/ghost.ts'] });
    expect(refused.out).toContain('nope/ghost.ts');
    expect(refused.out).not.toContain('  src/fresh.ts');
    expect(await stateOf(db, task.id)).not.toBe('validating');
    await complete({ acChecks: [entry(1)], files: ['src/fresh.ts'] });
    cwd.mockRestore();
    expect(await stateOf(db, task.id)).toBe('validating');
  });

  it('refuses a guide name that does not exist', async () => {
    await complete({ acChecks: [entry(1)], files: ['src/lane.ts'] });
    const r = await complete({
      acChecks: [entry(1, ran)],
      request: REQUEST,
      guides: ['lane', 'panel'],
    });
    expect(r.out).toContain('No such guide: "panel"');
    expect(await stateOf(db, task.id)).toBe('validating');
  });

  it('passes a verdict naming the guide of every changed file', async () => {
    await complete({ acChecks: [entry(1)], files: ['src/lane.ts'] });
    await complete({ acChecks: [entry(1, ran)], request: REQUEST });
    expect(await stateOf(db, task.id)).toBe('done');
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
      {
        title: 'both parts',
        summary: 'both parts',
        verify: 'both',
        acs: ['child part works', 'glue works'],
      },
      { embedding: ZERO_EMBEDDING },
    );
    const child = await insertTask(
      db,
      { title: 'child part', summary: 'child part', verify: 'child', parent: parent.id },
      { embedding: ZERO_EMBEDDING },
    );
    const kid = shortId(child.id);
    const psid = shortId(parent.id);
    await step(db, {
      page: 'complete',
      task: kid,
      evidence: 'built',
      check: CHECK,
      guides: ['lane'],
      files: [],
      acChecks: [entry(1)],
    });
    await step(db, {
      page: 'complete',
      task: kid,
      evidence: 're-ran',
      check: CHECK,
      guides: ['lane'],
      files: [],
      acChecks: [entry(1, ran)],
      request: REQUEST,
    });
    expect(await stateOf(db, child.id)).toBe('done');
    await step(db, {
      page: 'complete',
      task: psid,
      evidence: 'glued',
      check: CHECK,
      guides: ['lane'],
      files: [],
      acChecks: [entry(2)],
      acCoverage: [{ ac: 1, subtask: kid }],
    });
    await step(db, {
      page: 'complete',
      task: psid,
      evidence: 're-ran glue',
      check: CHECK,
      guides: ['lane'],
      files: [],
      acChecks: [entry(2, ran)],
      request: REQUEST,
    });
    expect(await stateOf(db, parent.id)).toBe('done');
  });
});
