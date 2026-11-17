import type { Surreal } from 'surrealdb';
import { execSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TaskRecord } from './db/schema.ts';
import { ArgvKind } from './argv.ts';
import { createMemDb } from './db/engine.ts';
import { insertMessage } from './db/messages.ts';
import { insertTask } from './db/tasks.ts';
import { shortId } from './display.ts';
import { KNOWN_TOOLS, SEED } from './recipes/seed.ts';
import { MACHINE, reviseRecipe } from './recipes/store.ts';
import { runStep } from './step.ts';

/**
 * Every criterion carries its own proof (task 3s1sfe52nl5n77chfino): one proven criterion no longer
 * carries the rest. A read counts only as a named exception, never of a file the worker wrote.
 */

const ZERO_EMBEDDING = new Array<number>(384).fill(0);
const ROOT = mkdtempSync(join(tmpdir(), 'harness-proof-per-ac-'));
writeFileSync(join(ROOT, 'fact.md'), 'old fact\n');
const VCS_CMD = `${SEED.vcs.name} -c user.email=t@t -c user.name=t`;
execSync(
  `${SEED.vcs.name} init -q && ${SEED.vcs.name} add fact.md && GIT_COMMITTER_DATE=2020-01-01T00:00:00 ${VCS_CMD} commit -qm base --date=2020-01-01T00:00:00`,
  { cwd: ROOT },
);
const RUNS = 'node -e "process.exit(0)"';
const READ_OWN = 'grep -q "x" leads.md';
const READ_FACT = 'grep -q "old fact" fact.md';

async function step(db: Surreal, payload: unknown): Promise<{ code: number; out: string }> {
  const out: string[] = [];
  const log = vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
    out.push(args.map(a => String(a)).join(' '));
  });
  const code = await runStep(db, JSON.stringify(payload), ArgvKind.requests);
  log.mockRestore();
  return { code, out: out.join('\n') };
}

async function stateOf(db: Surreal, id: TaskRecord['id']): Promise<string | undefined> {
  const [rows] = await db.query<[TaskRecord[]]>('SELECT state FROM $id', { id });
  return rows?.[0]?.state;
}

describe('each criterion needs its own proof', () => {
  let db: Surreal;
  let task: TaskRecord;
  let sid: string;

  beforeEach(async () => {
    process.env.GUIDE_PROJECT_ROOT = ROOT;
    ({ db } = await createMemDb());
    await reviseRecipe(db, {
      op: 'guide:lane',
      scope: MACHINE,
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
    task = await insertTask(
      db,
      {
        title: 'cut suite time',
        summary: 'cut suite time',
        verify: 'suite faster',
        acs: ['suite is faster', 'no test fails'],
      },
      { embedding: ZERO_EMBEDDING },
    );
    sid = shortId(task.id);
  });

  afterEach(async () => {
    await db.close();
    vi.restoreAllMocks();
  });

  const toValidating = () =>
    step(db, {
      page: 'complete',
      task: sid,
      request: 'the user asked for this change; ran the product and saw it do exactly that',
      guides: ['lane'],
      files: [],
      evidence: 'ran it',
      check: RUNS,
      acChecks: [
        {
          ac: 1,
          checked: RUNS,
          result: 'exit 0, 80s',
          reachedFrom: 'src/extension/index.ts activate → code under test',
          accepted: 'ran it from the product entry point and saw it work',
          acceptedBy: 'run',
        },
        {
          ac: 2,
          checked: RUNS,
          result: 'exit 0, 0 failed',
          reachedFrom: 'src/extension/index.ts activate → code under test',
          accepted: 'ran it from the product entry point and saw it work',
          acceptedBy: 'run',
        },
      ],
    });

  it('triage refuses a criterion that names no proof', async () => {
    const m = await insertMessage(db, 'make it nicer');
    const r = await step(db, {
      page: 'triage',
      message: shortId(m.id),
      acs: ['the export works properly'],
    });
    expect(r.out).toContain('names no proof');
    expect(r.code).not.toBe(0);
  });

  it('revise refuses a criterion that names no proof', async () => {
    const r = await step(db, { page: 'revise', task: sid, acs: ['code is cleaner'] });
    expect(r.out).toContain('names no proof');
  });

  it('builder: one run no longer carries a criterion proven by a read', async () => {
    const r = await step(db, {
      page: 'complete',
      task: sid,
      request: 'the user asked for this change; ran the product and saw it do exactly that',
      guides: ['lane'],
      files: [],
      evidence: 'ran it',
      check: `${RUNS} && ${READ_FACT}`,
      acChecks: [
        {
          ac: 1,
          checked: RUNS,
          result: 'exit 0, suite ran in 80s',
          reachedFrom: 'src/extension/index.ts activate → code under test',
          accepted: 'ran it from the product entry point and saw it work',
          acceptedBy: 'run',
        },
        {
          ac: 2,
          checked: READ_FACT,
          result: 'line 1 holds old fact',
          reachedFrom: 'src/extension/index.ts activate → code under test',
          accepted: 'ran it from the product entry point and saw it work',
          acceptedBy: 'run',
        },
      ],
    });
    expect(r.out).toContain('AC 2 has no run-based proof');
    expect(await stateOf(db, task.id)).not.toBe('validating');
  });

  it('builder: a read passes when it names exception 2 on a file the work did not write', async () => {
    const r = await step(db, {
      page: 'complete',
      task: sid,
      request: 'the user asked for this change; ran the product and saw it do exactly that',
      guides: ['lane'],
      files: [],
      evidence: 'ran it',
      check: `${RUNS} && ${READ_FACT}`,
      acChecks: [
        {
          ac: 1,
          checked: RUNS,
          result: 'exit 0, suite ran in 80s',
          reachedFrom: 'src/extension/index.ts activate → code under test',
          accepted: 'ran it from the product entry point and saw it work',
          acceptedBy: 'run',
        },
        {
          ac: 2,
          checked: READ_FACT,
          result: 'line 1 holds old fact',
          reachedFrom: 'src/extension/index.ts activate → code under test',
          accepted: 'ran it from the product entry point and saw it work',
          acceptedBy: 'run',
          exception: 2,
        },
      ],
    });
    expect(r.code).toBe(0);
    expect(await stateOf(db, task.id)).toBe('validating');
  });

  it('builder: exception 3 is never proof', async () => {
    const r = await step(db, {
      page: 'complete',
      task: sid,
      request: 'the user asked for this change; ran the product and saw it do exactly that',
      guides: ['lane'],
      files: [],
      evidence: 'ran it',
      check: `${RUNS} && ${READ_OWN}`,
      acChecks: [
        {
          ac: 1,
          checked: RUNS,
          result: 'exit 0, suite ran in 80s',
          reachedFrom: 'src/extension/index.ts activate → code under test',
          accepted: 'ran it from the product entry point and saw it work',
          acceptedBy: 'run',
        },
        {
          ac: 2,
          checked: READ_OWN,
          result: 'line 1 holds x',
          reachedFrom: 'src/extension/index.ts activate → code under test',
          accepted: 'ran it from the product entry point and saw it work',
          acceptedBy: 'run',
          exception: 3,
        },
      ],
    });
    expect(r.out).toContain('AC 2 has no run-based proof');
  });

  it('validator: a read with no exception is refused', async () => {
    await toValidating();
    const r = await step(db, {
      page: 'complete',
      task: sid,
      request: 'the user asked for this change; ran the product and saw it do exactly that',
      guides: ['lane'],
      files: [],
      evidence: 'approve',
      check: `${RUNS} && ${READ_FACT}`,
      acChecks: [
        {
          ac: 1,
          checked: RUNS,
          result: 'exit 0, suite ran in 80s',
          reachedFrom: 'src/extension/index.ts activate → code under test',
          accepted: 'ran it from the product entry point and saw it work',
          acceptedBy: 'run',
        },
        {
          ac: 2,
          checked: READ_FACT,
          result: 'line 1 holds old fact',
          reachedFrom: 'src/extension/index.ts activate → code under test',
          accepted: 'ran it from the product entry point and saw it work',
          acceptedBy: 'run',
        },
      ],
    });
    expect(r.out).toContain('AC 2 has no run-based proof');
    expect(await stateOf(db, task.id)).toBe('validating');
  });

  it('validator: an exception-2 read of a worker-written file is refused', async () => {
    // The work wrote and committed leads.md after the task started.
    await db.query('UPDATE $id SET started_at = time::now() - 1m', { id: task.id });
    writeFileSync(join(ROOT, 'leads.md'), 'x\n');
    execSync(`${SEED.vcs.name} add leads.md && ${VCS_CMD} commit -qm leads`, { cwd: ROOT });
    await toValidating();
    const r = await step(db, {
      page: 'complete',
      task: sid,
      request: 'the user asked for this change; ran the product and saw it do exactly that',
      guides: ['lane'],
      files: [],
      evidence: 'approve',
      check: `${RUNS} && ${READ_OWN}`,
      acChecks: [
        {
          ac: 1,
          checked: RUNS,
          result: 'exit 0, suite ran in 80s',
          reachedFrom: 'src/extension/index.ts activate → code under test',
          accepted: 'ran it from the product entry point and saw it work',
          acceptedBy: 'run',
        },
        {
          ac: 2,
          checked: READ_OWN,
          result: 'line 1 holds x',
          reachedFrom: 'src/extension/index.ts activate → code under test',
          accepted: 'ran it from the product entry point and saw it work',
          acceptedBy: 'run',
          exception: 2,
        },
      ],
    });
    expect(r.out).toContain('reads leads.md, a file the work wrote');
    expect(await stateOf(db, task.id)).toBe('validating');
  });

  it('validator: an exception-2 read of an untouched file is accepted', async () => {
    await toValidating();
    const r = await step(db, {
      page: 'complete',
      task: sid,
      request: 'the user asked for this change; ran the product and saw it do exactly that',
      guides: ['lane'],
      files: [],
      evidence: 'approve',
      check: `${RUNS} && ${READ_FACT}`,
      acChecks: [
        {
          ac: 1,
          checked: RUNS,
          result: 'exit 0, suite ran in 80s',
          reachedFrom: 'src/extension/index.ts activate → code under test',
          accepted: 'ran it from the product entry point and saw it work',
          acceptedBy: 'run',
        },
        {
          ac: 2,
          checked: READ_FACT,
          result: 'line 1 holds old fact',
          reachedFrom: 'src/extension/index.ts activate → code under test',
          accepted: 'ran it from the product entry point and saw it work',
          acceptedBy: 'run',
          exception: 2,
        },
      ],
    });
    expect(r.code).toBe(0);
    expect(await stateOf(db, task.id)).toBe('done');
  });

  it('help states the rule with no library or tool names', async () => {
    const acs = (await step(db, { help: 'complete-acs' })).out;
    const rule = acs.slice(
      acs.indexOf('EACH CRITERION NEEDS ITS OWN PROOF'),
      acs.indexOf('BRANCH task'),
    );
    expect(rule).toContain('"exception":2');
    const criteria = (await step(db, { help: 'criteria' })).out;
    expect(criteria).toContain('PROOF KIND');
    for (const text of [rule, criteria])
      expect(text).not.toMatch(new RegExp(`\\b(${[...KNOWN_TOOLS, 'npm'].join('|')})\\b`, 'i'));
  });

  const redStep = (rev: string, read = `! ${SEED.vcs.name} show ${rev}^:fact.md | grep -q 'new fact'`) =>
    step(db, {
      page: 'complete',
      task: sid,
      request: 'the user asked for this change; ran the product and saw it do exactly that',
      guides: ['lane'],
      files: [],
      evidence: 'ran it',
      check: `${RUNS} && ${read}`,
      acChecks: [
        {
          ac: 1,
          checked: RUNS,
          result: 'exit 0, suite ran in 80s',
          reachedFrom: 'src/extension/index.ts activate → code under test',
          accepted: 'ran it from the product entry point and saw it work',
          acceptedBy: 'run',
        },
        {
          ac: 2,
          checked: read,
          result: 'exit 0, pre-fix file lacks new fact',
          reachedFrom: 'src/extension/index.ts activate → code under test',
          accepted: 'ran it from the product entry point and saw it work',
          acceptedBy: 'run',
          exception: 4,
        },
      ],
    });
  const commit = (msg: string, date?: string) => {
    writeFileSync(join(ROOT, 'fact.md'), `${msg}\n`);
    const env = date ? { ...process.env, GIT_COMMITTER_DATE: date } : process.env;
    execSync(`${VCS_CMD} commit -qam ${msg}${date ? ` --date=${date}` : ''}`, { cwd: ROOT, env });
    return execSync(`${SEED.vcs.name} rev-parse --short HEAD`, { cwd: ROOT, encoding: 'utf8' }).trim();
  };

  it('builder: exception-4 read of a fix older than the task is refused', async () => {
    const old = commit('older', '2021-01-01T00:00:00');
    const r = await redStep(old);
    expect(r.code).not.toBe(0);
    expect(r.out).toContain('older than this task');
    expect(r.out).toContain(old);
    expect(await stateOf(db, task.id)).not.toBe('validating');
  });

  it('builder: exception-4 read of a fix made after the task started passes', async () => {
    const fresh = commit('fresh');
    const r = await redStep(fresh);
    expect(r.code).toBe(0);
    expect(await stateOf(db, task.id)).toBe('validating');
  });

  it('builder: exception-4 read naming no resolvable commit is refused', async () => {
    const r = await redStep('0000000');
    expect(r.code).not.toBe(0);
    expect(r.out).toContain('0000000');
  });
});
