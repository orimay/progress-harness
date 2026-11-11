import type { Surreal } from 'surrealdb';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TaskRecord } from './db/schema.ts';
import { ArgvKind } from './argv.ts';
import { createMemDb } from './db/engine.ts';
import { insertTask } from './db/tasks.ts';
import { shortId } from './display.ts';
import { SEED } from './recipes/seed.ts';
import { MACHINE, reviseRecipe } from './recipes/store.ts';
import { runStep } from './step.ts';

/**
 * msg 1iiri14g: a validator's verdict moves a task to done only when each criterion it answers is
 * proven by a command in its check. One no command can prove goes to the user as a confirm
 * question; their answer hands the task back to the validator, and only then may it pass.
 */

const ZERO_EMBEDDING = new Array<number>(384).fill(0);
const ROOT = mkdtempSync(join(tmpdir(), 'harness-validator-judgement-root-'));
const CHECK = 'node -e "process.exit(0)"';
const LOOKED = 'read src/webview/components/TaskRow.vue lines 10-20';

async function readTask(db: Surreal, task: TaskRecord): Promise<TaskRecord> {
  const [rows] = await db.query<[TaskRecord[]]>('SELECT * FROM $id', { id: task.id });
  const row = rows?.[0];
  if (!row) throw new Error(`task ${task.id.toString()} vanished`);
  return row;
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

const verdict = (sid: string): unknown => ({
  page: 'complete',
  task: sid,
  request: 'the user asked for this change; ran the product and saw it do exactly that',
  guides: ['lane'],
  files: [],
  evidence: 're-ran the command, looked at the label',
  check: CHECK,
  acChecks: [
    {
      ac: 1,
      checked: CHECK,
      result: 'exit 0, command runs',
      reachedFrom: 'src/extension/index.ts activate → code under test',
      accepted: 'ran it from the product entry point and saw it work',
      acceptedBy: 'run',
    },
    {
      ac: 2,
      checked: LOOKED,
      result: 'label reads "judgement only"',
      reachedFrom: 'src/extension/index.ts activate → code under test',
      accepted: 'ran it from the product entry point and saw it work',
      acceptedBy: 'run',
    },
  ],
});

/** A task with one criterion a command proves and one only a look can, built and awaiting a validator. */
async function validatingTask(db: Surreal): Promise<{ task: TaskRecord; sid: string }> {
  const task = await insertTask(
    db,
    {
      title: 'label judged criteria',
      summary: 'label judged criteria',
      verify: 'label shows',
      acs: ['the command runs', 'the label reads right'],
    },
    { embedding: ZERO_EMBEDDING },
  );
  const sid = shortId(task.id);
  const v = verdict(sid) as { acChecks: object[] };
  // The builder declares the look as exception 1: no command can exist for it.
  const built = await step(db, {
    ...v,
    acChecks: [v.acChecks[0], { ...v.acChecks[1], exception: 1 }],
    request: 'the user asked for this change; ran the product and saw it do exactly that',
    guides: ['lane'],
    files: [],
    evidence: 'built the label',
  });
  expect(built.code).toBe(0);
  expect((await readTask(db, task)).state).toBe('validating');
  return { task, sid };
}

describe("a validator's judgement-only verdict", () => {
  let db: Surreal;
  let savedRoot: string | undefined;

  beforeEach(async () => {
    savedRoot = process.env.GUIDE_PROJECT_ROOT;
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
  });

  afterEach(async () => {
    await db.close();
    vi.restoreAllMocks();
    if (savedRoot === undefined) delete process.env.GUIDE_PROJECT_ROOT;
    else process.env.GUIDE_PROJECT_ROOT = savedRoot;
  });

  it('is refused, names the criterion, and offers the confirm question', async () => {
    const { task, sid } = await validatingTask(db);
    const refused = await step(db, verdict(sid));
    expect(refused.out).toContain('verdict rests on judgement for AC 2');
    expect(refused.out).not.toContain('AC 1 (');
    expect(refused.out).toContain('"confirmAcs":[2]');
    expect((await readTask(db, task)).state).toBe('validating');
  });

  it('passes once the user answered the confirm question, which hands the task back to the validator', async () => {
    const { task, sid } = await validatingTask(db);
    const asked = await step(db, {
      page: 'question',
      task: sid,
      confirmAcs: [2],
      unclear: 'whether "reads right" means exact text',
      ask: 'The label reads "judgement only" on criterion 2 — confirm?',
      verify: 'user confirms or says what is wrong',
      summary: 'Confirm the judgement label',
    });
    expect(asked.code).toBe(0);
    const parked = await readTask(db, task);
    expect(parked.state).toBe('questions');
    const qid = parked.questions?.[0]?.id;
    expect(parked.questions?.[0]?.confirm_acs).toEqual([2]);
    await step(db, { page: 'answer', task: sid, question: qid, answer: 'yes, looks right' });
    expect((await readTask(db, task)).state).toBe('validating');

    const opened = await step(db, { page: 'start', task: sid });
    expect(opened.out).toContain(`AC 2 (question ${qid}): yes, looks right`);
    const passed = await step(db, verdict(sid));
    expect(passed.code).toBe(0);
    const done = await readTask(db, task);
    expect(done.state).toBe('done');
    expect(done.ac_checks?.find(c => c.ac === 2)?.judgement).toContain(
      `user confirmed (question ${qid}): yes, looks right`,
    );
  });

  it('is not unlocked by an ordinary question, which still sends the task back to a builder', async () => {
    const { task, sid } = await validatingTask(db);
    await step(db, {
      page: 'question',
      task: sid,
      ask: 'Which colour?',
      verify: 'colour picked',
      summary: 'Pick a colour',
    });
    const qid = (await readTask(db, task)).questions?.[0]?.id;
    await step(db, { page: 'answer', task: sid, question: qid, answer: 'blue' });
    expect((await readTask(db, task)).state).toBe('open');
  });

  it('refuses a confirm question on a task that is not awaiting a validator', async () => {
    const task = await insertTask(
      db,
      { title: 'plain task', summary: 'plain task', verify: 'done', acs: ['it works'] },
      { embedding: ZERO_EMBEDDING },
    );
    const sid = shortId(task.id);
    const refused = await step(db, {
      page: 'question',
      task: sid,
      confirmAcs: [1],
      ask: 'Confirm?',
      verify: 'x',
      summary: 'Confirm it',
    });
    expect(refused.out).toContain('not validating');
    expect((await readTask(db, task)).questions ?? []).toHaveLength(0);
  });
});

/**
 * msg 1jutbo5j: no command can prove a criterion, the requirement is clear, evidence is recorded —
 * the validator judges it and says why; the user is asked only when the requirement is unclear.
 */
describe("a validator's own judgement on a no-command criterion", () => {
  let db: Surreal;
  let savedRoot: string | undefined;

  beforeEach(async () => {
    savedRoot = process.env.GUIDE_PROJECT_ROOT;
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
  });

  afterEach(async () => {
    await db.close();
    vi.restoreAllMocks();
    if (savedRoot === undefined) delete process.env.GUIDE_PROJECT_ROOT;
    else process.env.GUIDE_PROJECT_ROOT = savedRoot;
  });

  const judgedVerdict = (sid: string, judged: string): unknown => ({
    page: 'complete',
    task: sid,
    request: 'the user asked for this change; ran the product and saw it do exactly that',
    guides: ['lane'],
    files: [],
    evidence: 're-ran the command, read the recorded audit',
    check: CHECK,
    acChecks: [
      {
        ac: 1,
        checked: CHECK,
        result: 'exit 0, command runs',
        reachedFrom: 'src/extension/index.ts activate → code under test',
        accepted: 'ran it from the product entry point and saw it work',
        acceptedBy: 'run',
      },
      {
        ac: 2,
        checked: LOOKED,
        result: 'label reads "judgement only"',
        reachedFrom: 'src/extension/index.ts activate → code under test',
        accepted: 'ran it from the product entry point and saw it work',
        acceptedBy: 'run',
        judged,
      },
    ],
  });

  it('passes with no user question and records what was read and why it held', async () => {
    const { task, sid } = await validatingTask(db);
    const passed = await step(
      db,
      judgedVerdict(sid, 'criterion asks the label to read right; it reads the asked text'),
    );
    expect(passed.code, passed.out).toBe(0);
    const done = await readTask(db, task);
    expect(done.state).toBe('done');
    expect(done.questions ?? []).toHaveLength(0);
    const ac2 = done.ac_checks?.find(c => c.ac === 2)?.judgement ?? '';
    expect(ac2).toContain(LOOKED);
    expect(ac2).toContain('label reads "judgement only"');
    expect(ac2).toContain('it reads the asked text');
  });

  it('is still refused when "judged" is blank', async () => {
    const { task, sid } = await validatingTask(db);
    const refused = await step(db, judgedVerdict(sid, '  '));
    expect(refused.out).toContain('verdict rests on judgement for AC 2');
    expect((await readTask(db, task)).state).toBe('validating');
  });

  it('refuses a question that only asks the user to confirm recorded work', async () => {
    const { task, sid } = await validatingTask(db);
    const refused = await step(db, {
      page: 'question',
      task: sid,
      confirmAcs: [2],
      ask: 'Label reads right — confirm?',
      verify: 'user confirms',
      summary: 'Confirm label',
    });
    expect(refused.code).not.toBe(0);
    expect(refused.out).toContain('"unclear"');
    expect((await readTask(db, task)).questions ?? []).toHaveLength(0);
  });

  it('asks the user when the requirement is unclear, naming what is', async () => {
    const { task, sid } = await validatingTask(db);
    const asked = await step(db, {
      page: 'question',
      task: sid,
      confirmAcs: [2],
      unclear: '"reads right" names no wording',
      ask: 'Which wording should the label carry?',
      verify: 'user names the wording',
      summary: 'Label wording unclear',
    });
    expect(asked.code, asked.out).toBe(0);
    const parked = await readTask(db, task);
    expect(parked.state).toBe('questions');
    expect(parked.questions?.[0]?.ask).toContain('"reads right" names no wording');
  });
});

/**
 * A fact on disk (a log line, a file that has no X, a bundle newer than its source) has no command
 * that "runs the work": a read that can fail IS its proof. Run by the validator in its own check,
 * that read is independent of the builder, so it passes — no confirm question to a user who never
 * saw the task. A read the check did not run is still judgement.
 */
describe("a validator's read-only proof", () => {
  let db: Surreal;
  let savedRoot: string | undefined;
  const file = join(ROOT, 'startup.log');
  const READ = `grep -q "own blocks max 95 ms" ${file}`;

  beforeEach(async () => {
    savedRoot = process.env.GUIDE_PROJECT_ROOT;
    process.env.GUIDE_PROJECT_ROOT = ROOT;
    writeFileSync(file, 'STARTUP own blocks max 95 ms\n');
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
  });

  afterEach(async () => {
    await db.close();
    vi.restoreAllMocks();
    if (savedRoot === undefined) delete process.env.GUIDE_PROJECT_ROOT;
    else process.env.GUIDE_PROJECT_ROOT = savedRoot;
  });

  const readVerdict = (sid: string, check: string): unknown => ({
    page: 'complete',
    task: sid,
    request: 'the user asked for this change; ran the product and saw it do exactly that',
    guides: ['lane'],
    files: [],
    evidence: 're-ran the command, grepped the startup log',
    check,
    acChecks: [
      {
        ac: 1,
        checked: CHECK,
        result: 'exit 0, command runs',
        reachedFrom: 'src/extension/index.ts activate → code under test',
        accepted: 'ran it from the product entry point and saw it work',
        acceptedBy: 'run',
      },
      {
        ac: 2,
        checked: READ,
        result: 'exit 0, line found',
        reachedFrom: 'src/extension/index.ts activate → code under test',
        accepted: 'ran it from the product entry point and saw it work',
        acceptedBy: 'run',
        exception: 2,
      },
    ],
  });

  it('passes when the read ran in its check, with no question parked', async () => {
    const { task, sid } = await validatingTask(db);
    const passed = await step(db, readVerdict(sid, `${CHECK} && ${READ}`));
    expect(passed.out).not.toContain('confirmAcs');
    expect(passed.code).toBe(0);
    const done = await readTask(db, task);
    expect(done.state).toBe('done');
    expect(done.questions ?? []).toHaveLength(0);
  });

  it('is refused when the read is named, did not run in its check, and fails', async () => {
    const { task, sid } = await validatingTask(db);
    writeFileSync(file, 'STARTUP own blocks max 120 ms\n');
    const refused = await step(db, readVerdict(sid, CHECK));
    expect(refused.out).toContain('verdict rests on judgement for AC 2');
    expect((await readTask(db, task)).state).toBe('validating');
  });

  it('offers the confirm question only for a look or a wording, not for a fact a read can prove', async () => {
    const { sid } = await validatingTask(db);
    const refused = await step(db, verdict(sid));
    expect(refused.out).toMatch(/grep|test -nt|cmp/);
  });
});

/**
 * MEASURED 2026-10-16: "test seen failing first" went to the user as a question 7
 * times on one task. A past red step is a fact in history: reads of the fix commit's parent prove it.
 */
describe('a refused validator verdict on a past red step', () => {
  let db: Surreal;
  let savedRoot: string | undefined;

  beforeEach(async () => {
    savedRoot = process.env.GUIDE_PROJECT_ROOT;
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
  });

  afterEach(async () => {
    await db.close();
    vi.restoreAllMocks();
    if (savedRoot === undefined) delete process.env.GUIDE_PROJECT_ROOT;
    else process.env.GUIDE_PROJECT_ROOT = savedRoot;
  });

  it('names the pre-fix revision read, not a question', async () => {
    const { sid } = await validatingTask(db);
    const refused = await step(db, verdict(sid));
    expect(refused.out).toContain(`${SEED.vcs.name} show <c>^:`);
  });
});

/**
 * Task upxvxm12, 2026-10-18 audit: 13 of 15 opencode validator runs had their first `complete`
 * refused with "is not a command that ran in this check" — the rule (each `checked` is a branch
 * of `check`, verbatim) was never stated, so runs retried and grepped the bundle to learn it.
 */
describe('a validator verdict naming commands absent from its check', () => {
  let db: Surreal;
  let savedRoot: string | undefined;
  const COUNT = `${SEED.vcs.name} show HEAD --stat`;
  const TEST = 'node -e "process.exit(0)" -- second';

  beforeEach(async () => {
    savedRoot = process.env.GUIDE_PROJECT_ROOT;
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
  });

  afterEach(async () => {
    await db.close();
    vi.restoreAllMocks();
    if (savedRoot === undefined) delete process.env.GUIDE_PROJECT_ROOT;
    else process.env.GUIDE_PROJECT_ROOT = savedRoot;
  });

  const absent = (sid: string, check: string, ac2: string): unknown => ({
    page: 'complete',
    task: sid,
    request: 'the user asked for this change; ran the product and saw it do exactly that',
    guides: ['lane'],
    files: [],
    evidence: 're-ran both',
    check,
    acChecks: [
      {
        ac: 1,
        checked: CHECK,
        result: 'exit 0, command runs',
        reachedFrom: 'src/extension/index.ts activate → code under test',
        accepted: 'ran it from the product entry point and saw it work',
        acceptedBy: 'run',
      },
      {
        ac: 2,
        checked: ac2,
        result: 'exit 0, ran',
        reachedFrom: 'src/extension/index.ts activate → code under test',
        accepted: 'ran it from the product entry point and saw it work',
        acceptedBy: 'run',
      },
    ],
  });

  it('names the verbatim-branch rule and the check with every named command chained by &&', async () => {
    const { sid } = await validatingTask(db);
    const red = 'node -e "process.exit(3)" -- second';
    const refused = await step(db, absent(sid, CHECK, red));
    expect(refused.out).toContain('verdict rests on judgement for AC 2');
    expect(refused.out).toContain('each "checked" = one command copied verbatim from "check"');
    expect(refused.out).toContain(`"check":${JSON.stringify(`${CHECK} && ${red}`)}`);
  });

  it('adds only the missing branch of a chained checked, once, when two criteria name it', async () => {
    const { task, sid } = await validatingTask(db);
    const refused = await step(db, {
      ...(absent(sid, CHECK, `${CHECK} && ${COUNT}`) as object),
      acChecks: [
        {
          ac: 1,
          checked: COUNT,
          result: 'lists one changed file',
          reachedFrom: 'src/extension/index.ts activate → code under test',
          accepted: 'ran it from the product entry point and saw it work',
          acceptedBy: 'run',
        },
        {
          ac: 2,
          checked: `${CHECK} && ${COUNT}`,
          result: 'exit 0, ran',
          reachedFrom: 'src/extension/index.ts activate → code under test',
          accepted: 'ran it from the product entry point and saw it work',
          acceptedBy: 'run',
        },
      ],
    });
    expect(refused.out).toContain(`"check":${JSON.stringify(`${CHECK} && ${COUNT}`)}`);
    expect(refused.out).not.toContain(`${COUNT} && ${COUNT}`);
    expect((await readTask(db, task)).state).toBe('validating');
  });

  // Audit 6guqongt, 2026-10-22: 17 of 46 validator runs needed 2-3 completes. The suggested check
  // carried prose ('... and storydeck X.stories.ts in app/web'), and the retry wrote paths
  // relative to the shell's cwd (app/web) when the check runs from the project root.
  it('names the project root as the check cwd and leaves prose out of the suggested check', async () => {
    const { sid } = await validatingTask(db);
    const refused = await step(
      db,
      absent(sid, CHECK, `${TEST} and storydeck Row.stories.ts in app/web`),
    );
    expect(refused.out).toContain(`runs from project root ${ROOT}`);
    expect(refused.out).not.toContain(
      `"check":${JSON.stringify(`${CHECK} && ${TEST} and storydeck`).slice(0, -1)}`,
    );
    expect(refused.out).toContain(`"check":${JSON.stringify(CHECK)}`);
  });

  it('passes when the corrected check is sent', async () => {
    const { task, sid } = await validatingTask(db);
    const passed = await step(db, absent(sid, `${CHECK} && ${TEST}`, TEST));
    expect(passed.code).toBe(0);
    expect((await readTask(db, task)).state).toBe('done');
  });
});

/**
 * Task ywtozpgy, 2026-10-21 audit: 14 validator completes refused in 12 of 18 runs, "is not a
 * command that ran in this check". The brief said it, the receipt said "re-run each `checked`" —
 * a worker's "read X:10-20" copied back is refused. The start page states the rule before the first verdict.
 */
describe('the validating start page', () => {
  let db: Surreal;
  let savedRoot: string | undefined;
  const RULE =
    'YOUR verdict: each acChecks "checked" = one command copied verbatim from YOUR "check"';

  beforeEach(async () => {
    savedRoot = process.env.GUIDE_PROJECT_ROOT;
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
  });

  afterEach(async () => {
    await db.close();
    vi.restoreAllMocks();
    if (savedRoot === undefined) delete process.env.GUIDE_PROJECT_ROOT;
    else process.env.GUIDE_PROJECT_ROOT = savedRoot;
  });

  it('states the command-per-criterion rule, with the read form that passes', async () => {
    const { sid } = await validatingTask(db);
    const page = await step(db, { page: 'start', task: sid });
    expect(page.out).toContain(RULE);
    expect(page.out).toContain("`grep -q '<line>' X`");
  });

  it('is not printed for a task not yet built', async () => {
    const task = await insertTask(
      db,
      { title: 'open one', summary: 'open one', verify: 'x', acs: ['a'] },
      { embedding: ZERO_EMBEDDING },
    );
    const page = await step(db, { page: 'start', task: shortId(task.id) });
    expect(page.out).not.toContain(RULE);
  });
});

/**
 * Task otb4kccimqgmc0cro5ua, 2026-10-24 audit: 16 refusals on 13 tasks printed the check that would
 * pass and waited for the validator to re-send it. Every `checked` a command? The tracker runs
 * that check itself and takes the verdict in the same call.
 */
describe('a validator verdict whose commands the check did not chain', () => {
  let db: Surreal;
  let savedRoot: string | undefined;
  const TEST = 'node -e "process.exit(0)" -- second';
  const FAIL = 'node -e "process.exit(3)"';

  beforeEach(async () => {
    savedRoot = process.env.GUIDE_PROJECT_ROOT;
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
  });

  afterEach(async () => {
    await db.close();
    vi.restoreAllMocks();
    if (savedRoot === undefined) delete process.env.GUIDE_PROJECT_ROOT;
    else process.env.GUIDE_PROJECT_ROOT = savedRoot;
  });

  const unchained = (sid: string, ac2: string): unknown => ({
    page: 'complete',
    task: sid,
    request: 'the user asked for this change; ran the product and saw it do exactly that',
    guides: ['lane'],
    files: [],
    evidence: 're-ran both',
    check: CHECK,
    acChecks: [
      {
        ac: 1,
        checked: CHECK,
        result: 'exit 0, command runs',
        reachedFrom: 'src/extension/index.ts activate → code under test',
        accepted: 'ran it from the product entry point and saw it work',
        acceptedBy: 'run',
      },
      {
        ac: 2,
        checked: ac2,
        result: 'exit 0, ran',
        reachedFrom: 'src/extension/index.ts activate → code under test',
        accepted: 'ran it from the product entry point and saw it work',
        acceptedBy: 'run',
      },
    ],
  });

  it('is accepted in one call when the assembled check exits 0', async () => {
    const { task, sid } = await validatingTask(db);
    const passed = await step(db, unchained(sid, TEST));
    expect(passed.code).toBe(0);
    expect(passed.out).not.toContain('verdict rests on judgement');
    expect(passed.out).toContain(`${CHECK} && ${TEST}`);
    expect((await readTask(db, task)).state).toBe('done');
  });

  it('is refused when the assembled check exits non-zero', async () => {
    const { task, sid } = await validatingTask(db);
    const refused = await step(db, unchained(sid, FAIL));
    expect(refused.out).toContain('verdict rests on judgement for AC 2');
    expect(refused.out).toContain('exited 3');
    expect((await readTask(db, task)).state).toBe('validating');
  });

  it('is refused as judgement when a checked entry is prose', async () => {
    const { task, sid } = await validatingTask(db);
    const refused = await step(
      db,
      unchained(sid, `${TEST} and storydeck Row.stories.ts in app/web`),
    );
    expect(refused.out).toContain('verdict rests on judgement for AC 2');
    expect((await readTask(db, task)).state).toBe('validating');
  });
});

/**
 * msg vtf5tgfj (a component audit with 16 bug subtasks): the builder recorded "every bug child is
 * done" as judgement, and the validator asked the user to confirm it — a subtask state the tracker
 * reads itself. No such question; a verdict passes on it while every subtask is done, and only then.
 */
describe('a criterion saying every subtask is done', () => {
  let db: Surreal;
  let savedRoot: string | undefined;
  const CRITERIA = [
    'done-when: All checklist acs carry acChecks from one clean final pass',
    'done-when: every bug child is done.',
  ];

  beforeEach(async () => {
    savedRoot = process.env.GUIDE_PROJECT_ROOT;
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
  });

  afterEach(async () => {
    await db.close();
    vi.restoreAllMocks();
    if (savedRoot === undefined) delete process.env.GUIDE_PROJECT_ROOT;
    else process.env.GUIDE_PROJECT_ROOT = savedRoot;
  });

  const auditVerdict = (sid: string): unknown => ({
    page: 'complete',
    task: sid,
    request: 'the user asked for this change; ran the product and saw it do exactly that',
    guides: ['lane'],
    files: [],
    evidence: 're-ran the suite, read the subtask list',
    check: CHECK,
    acChecks: [
      {
        ac: 1,
        checked: CHECK,
        result: 'exit 0, checklist sweep green',
        reachedFrom: 'src/extension/index.ts activate → code under test',
        accepted: 'ran it from the product entry point and saw it work',
        acceptedBy: 'run',
      },
      {
        ac: 2,
        checked: 'read the start page subtask list',
        result: '16 subtasks, all shown done',
        reachedFrom: 'src/extension/index.ts activate → code under test',
        accepted: 'ran it from the product entry point and saw it work',
        acceptedBy: 'run',
        exception: 1,
      },
    ],
  });

  /** An audit parent with `n` bug subtasks, all done, built and awaiting a validator. */
  async function auditAwaitingValidator(
    n: number,
  ): Promise<{ task: TaskRecord; sid: string; bugs: TaskRecord[] }> {
    const task = await insertTask(
      db,
      {
        title: 'C131 PanelP2pSync audit',
        summary: 'C131 PanelP2pSync audit',
        verify: 'audit done',
        acs: CRITERIA,
      },
      { embedding: ZERO_EMBEDDING },
    );
    const bugs: TaskRecord[] = [];
    for (let i = 1; i <= n; i++)
      bugs.push(
        await insertTask(
          db,
          { title: `C131 bug ${i}`, summary: `C131 bug ${i}`, parent: task.id, state: 'done' },
          { embedding: ZERO_EMBEDDING },
        ),
      );
    const sid = shortId(task.id);
    const built = await step(db, {
      ...(auditVerdict(sid) as object),
      request: 'the user asked for this change; ran the product and saw it do exactly that',
      guides: ['lane'],
      files: [],
      evidence: 'audited the panel',
    });
    expect(built.code).toBe(0);
    expect((await readTask(db, task)).state).toBe('validating');
    return { task, sid, bugs };
  }

  it('is not handed to the validator as a confirm question', async () => {
    const { sid } = await auditAwaitingValidator(16);
    const brief = await step(db, { page: 'start', task: sid });
    expect(brief.out).not.toContain('"confirmAcs":[2]');
    expect(brief.out).not.toContain('"confirmAcs":[1,2]');
  });

  it('passes a judgement verdict on it with no question parked', async () => {
    const { task, sid } = await auditAwaitingValidator(16);
    const passed = await step(db, auditVerdict(sid));
    expect(passed.out).not.toContain('confirmAcs');
    expect(passed.code).toBe(0);
    const done = await readTask(db, task);
    expect(done.state).toBe('done');
    expect(done.questions ?? []).toHaveLength(0);
  });

  it('refuses a confirm question naming it', async () => {
    const { task, sid } = await auditAwaitingValidator(2);
    const refused = await step(db, {
      page: 'question',
      task: sid,
      confirmAcs: [2],
      ask: 'All bug subtasks done — confirm?',
      verify: 'x',
      summary: 'Confirm bugs done',
    });
    expect(refused.code).not.toBe(0);
    expect((await readTask(db, task)).questions ?? []).toHaveLength(0);
  });

  // msg doyi01vu: question qutf3ng asked the user whether "All 16 bug subtasks show as done".
  it.each([
    'All 16 bug subtasks show as done',
    'every bug subtask is shown done',
    'all children are marked done',
  ])('settles "%s" from subtask states, no question parked', async wording => {
    const task = await insertTask(
      db,
      {
        title: 'audit',
        summary: 'audit',
        verify: 'audit done',
        acs: ['the command runs', wording],
      },
      { embedding: ZERO_EMBEDDING },
    );
    for (let i = 1; i <= 3; i++)
      await insertTask(
        db,
        { title: `bug ${i}`, summary: `bug ${i}`, parent: task.id, state: 'done' },
        { embedding: ZERO_EMBEDDING },
      );
    const sid = shortId(task.id);
    expect(
      (
        await step(db, {
          ...(verdict(sid) as object),
          request: 'the user asked for this change; ran the product and saw it do exactly that',
          guides: ['lane'],
          files: [],
          evidence: 'audited',
        })
      ).code,
    ).toBe(0);
    const asked = await step(db, {
      page: 'question',
      task: sid,
      confirmAcs: [2],
      unclear: 'which list',
      ask: 'Confirm?',
      verify: 'x',
      summary: 'Confirm bugs done',
    });
    expect(asked.code).not.toBe(0);
    expect(asked.out).toContain('Tracker proves it');
    const passed = await step(db, verdict(sid));
    expect(passed.code).toBe(0);
    const done = await readTask(db, task);
    expect(done.state).toBe('done');
    expect(done.questions ?? []).toHaveLength(0);
  });

  it('still parks a confirm question for a criterion needing human judgement', async () => {
    const { task, sid } = await auditAwaitingValidator(2);
    const asked = await step(db, {
      page: 'question',
      task: sid,
      confirmAcs: [1],
      unclear: 'whether "clean" allows N/A items',
      ask: 'Does N/A count as clean?',
      verify: 'user says which reading holds',
      summary: 'Does N/A count as clean',
    });
    expect(asked.code).toBe(0);
    expect((await readTask(db, task)).questions?.map(q => q.confirm_acs)).toEqual([[1]]);
  });

  it('is refused once a subtask is reopened', async () => {
    const { task, sid, bugs } = await auditAwaitingValidator(2);
    await db.query('UPDATE $id SET state = "open"', { id: bugs[1]!.id });
    const refused = await step(db, auditVerdict(sid));
    expect(refused.code).not.toBe(0);
    expect(refused.out).toContain(shortId(bugs[1]!.id));
    expect((await readTask(db, task)).state).toBe('validating');
  });

  it('still needs proof for a criterion that only mentions subtasks in passing', async () => {
    const task = await insertTask(
      db,
      {
        title: 'docs',
        summary: 'docs',
        verify: 'docs',
        acs: ['the command runs', 'docs explain how every subtask is done and validated'],
      },
      { embedding: ZERO_EMBEDDING },
    );
    await insertTask(
      db,
      { title: 'child', summary: 'child', parent: task.id, state: 'done' },
      { embedding: ZERO_EMBEDDING },
    );
    const sid = shortId(task.id);
    const v = verdict(sid) as { acChecks: object[] };
    await step(db, {
      ...v,
      acChecks: [v.acChecks[0], { ...v.acChecks[1], exception: 1 }],
      request: 'the user asked for this change; ran the product and saw it do exactly that',
      guides: ['lane'],
      files: [],
      evidence: 'wrote docs',
    });
    const refused = await step(db, verdict(sid));
    expect(refused.out).toContain('verdict rests on judgement for AC 2');
  });
});
