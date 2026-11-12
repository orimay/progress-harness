/**
 * End-to-end: the task supervisor on a scratch project with a REAL isolation recipe
 * (`scripts/parallel-e2e/recipe.json`, version-control backed). Workers are real OS processes that
 * edit files in the cwd they are handed. Run by `scripts/parallel-e2e.sh`.
 */
import type { Surreal } from 'surrealdb';
import { execFile } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  RECIPE_PATH,
  runStep,
  selfTest,
  type IsolationRecipe,
} from '../engine/isolation-recipe.ts';
import { parallelStatus, recordSetupCost } from '../engine/parallel-guard.ts';
import { slow } from '../test-scale.ts';
import { createMemDb } from '../tracker/db/engine.ts';
import { insertTask, updateTaskFields } from '../tracker/db/tasks.ts';
import { createTaskSupervisor, TaskSpawn, TaskState } from './task-supervisor.ts';
import { SEED } from '../tracker/recipes/seed.ts';

const sh = promisify(execFile);
const RECIPE: IsolationRecipe = JSON.parse(
  readFileSync(join(__dirname, '..', '..', 'scripts', 'parallel-e2e', 'recipe.json'), 'utf8'),
);
const NO_EMBED = { embedding: Array.from({ length: 384 }, () => 0) };
const settle = (ms: number) => new Promise(r => setTimeout(r, ms));
async function until(cond: () => boolean, ms = slow(20_000)): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error('until: timed out');
    await settle(50);
  }
}

let db: Surreal;
beforeEach(async () => {
  ({ db } = await createMemDb(`parallel-e2e_${Date.now()}`));
});
afterEach(async () => {
  await db.close();
});

/** Scratch project: a.txt, b.txt, a green check script, the real recipe; the recipe's own setup makes it a repository. */
function project(): string {
  const dir = mkdtempSync(join(tmpdir(), 'parallel-e2e-'));
  for (const f of ['a.txt', 'b.txt']) writeFileSync(join(dir, f), 'seed\n');
  writeFileSync(join(dir, 'check.sh'), 'exit 0\n');
  mkdirSync(join(dir, '.guide'), { recursive: true });
  writeFileSync(join(dir, RECIPE_PATH), JSON.stringify(RECIPE));
  recordSetupCost(dir, 1);
  return dir;
}
/** Landings so far: the recipe's hand-back appends one line per landing. */
const landedCount = (dir: string) => {
  const f = join(dir, '.guide', 'landed.log');
  return existsSync(f) ? readFileSync(f, 'utf8').trim().split('\n').length : 0;
};
/** Runs the recipe's own setup once so the source is ready for hand-backs, then drops that space. */
function warm(dir: string): void {
  const space = join(mkdtempSync(join(tmpdir(), 'parallel-e2e-warm-')), 'space');
  expect(runStep(RECIPE.setup, space, dir).ok).toBe(true);
  runStep(RECIPE.teardown, space, dir);
}

type Work = { file: string; text: string; ms: number; blockedBy?: number };

async function run(dir: string, work: Work[], during?: () => void) {
  const ids: unknown[] = [];
  for (const [i, w] of work.entries()) {
    const row = await insertTask(
      db,
      {
        title: `e2e ${i}`,
        summary: `e2e ${i}`,
        tags: [`area-${i}`],
        ...(w.blockedBy !== undefined && { blocked_by: [ids[w.blockedBy] as never] }),
      },
      NO_EMBED,
    );
    ids.push(row.id);
  }
  const byTitle = new Map(work.map((w, i) => [`e2e ${i}`, w]));
  const spans = new Map<
    string,
    { start: number; end: number; cwd: string; sourceAtStart: string }
  >();
  const verdicts: { text: string; cwd: string; sourceHad: string }[] = [];
  let finished = 0;
  const spawn = async (task: { id: unknown; title?: string }, cwd?: string): Promise<TaskSpawn> => {
    const w = byTitle.get(String(task.title))!;
    const start = Date.now();
    const sourceAtStart = readFileSync(join(dir, w.file === 'a.txt' ? 'b.txt' : 'a.txt'), 'utf8');
    // The worker: a real process editing its own cwd, slowly.
    await sh(
      'sh',
      ['-c', `[ -z "$1" ] || printf '%s' "$1" > "$2"; sleep "$3"`, 'w', w.text, w.file, String(w.ms / 1000)],
      { cwd },
    );
    spans.set(w.text, { start, end: Date.now(), cwd: cwd!, sourceAtStart });
    await updateTaskFields(db, task.id as never, { state: 'validating' }, NO_EMBED);
    finished++;
    return TaskSpawn.worked;
  };
  const awaitVerdict = async (
    task: { id: unknown; title?: string },
    cwd: string,
  ): Promise<boolean> => {
    const w = byTitle.get(String(task.title))!;
    verdicts.push({ text: w.text, cwd, sourceHad: readFileSync(join(dir, w.file), 'utf8') });
    await updateTaskFields(db, task.id as never, { state: 'done' }, NO_EMBED);
    return true;
  };
  const sup = createTaskSupervisor({
    connect: () => Promise.resolve(db),
    spawn,
    awaitVerdict,
    projectDir: dir,
    lanes: 2,
  });
  sup.start();
  await until(() => {
    during?.();
    return (
      finished >= work.length &&
      sup.state() === TaskState.idle &&
      landedCount(dir) + (parallelStatus(dir).parallel ? 0 : 1) >= work.length
    );
  }).catch(() => undefined);
  await settle(500);
  await sup.stop();
  return { spans, verdicts };
}

describe('parallel lanes end to end, real recipe', () => {
  it('(1) the real recipe passes self-test and its setup cost is measured', () => {
    const t = selfTest(RECIPE);
    expect(t).toMatchObject({ ok: true });
    expect((t as { setupCostMs: number }).setupCostMs).toBeGreaterThan(0);
  });

  it('(2)(3) two real workers run at once in separate spaces, are validated there, then land one at a time', async () => {
    const dir = project();
    const r = await run(dir, [
      { file: 'a.txt', text: 'from A\n', ms: 1500 },
      { file: 'b.txt', text: 'from B\n', ms: 1500 },
    ]);
    const a = r.spans.get('from A\n')!;
    const b = r.spans.get('from B\n')!;
    const src = [
      readFileSync(join(dir, 'a.txt'), 'utf8'),
      readFileSync(join(dir, 'b.txt'), 'utf8'),
    ];
    const landed = landedCount(dir);
    const cost = parallelStatus(dir).setupCostMs;
    rmSync(dir, { recursive: true, force: true });
    expect(a.start < b.end && b.start < a.end).toBe(true);
    expect(new Set([a.cwd, b.cwd, dir]).size).toBe(3);
    expect(r.verdicts.every(v => v.cwd !== dir && v.sourceHad === 'seed\n')).toBe(true);
    expect(src).toEqual(['from A\n', 'from B\n']);
    // One landing commit per task: two separate hand-backs, not one merged write.
    expect(landed).toBe(2);
    expect(cost).toBeGreaterThan(0);
  });

  it('(2) a task blocked by another starts only once that one has LANDED in the source', async () => {
    const dir = project();
    const r = await run(dir, [
      { file: 'a.txt', text: 'from A\n', ms: 800 },
      { file: 'b.txt', text: 'from B\n', ms: 100, blockedBy: 0 },
    ]);
    const b = r.spans.get('from B\n');
    rmSync(dir, { recursive: true, force: true });
    expect(b?.sourceAtStart).toBe('from A\n');
  });

  it('three tasks in a row each run in a space and land through the hand-back', async () => {
    const dir = project();
    const r = await run(dir, [
      { file: 'a.txt', text: 'one\n', ms: 100 },
      // A task that changes no file (its work lives in the tracker) still hands back cleanly.
      { file: 'b.txt', text: '', ms: 100, blockedBy: 0 },
      { file: 'a.txt', text: 'three\n', ms: 100, blockedBy: 1 },
    ]);
    const landed = landedCount(dir);
    const cwds = [...r.spans.values()].map(s => s.cwd);
    const authors = (await sh(SEED.vcs.name, ['log', '--format=%an'], { cwd: dir })).stdout.trim().split('\n');
    const parallel = parallelStatus(dir).parallel;
    rmSync(dir, { recursive: true, force: true });
    expect(parallel).toBe(true);
    expect(cwds).toHaveLength(3);
    expect(cwds.filter(c => c === dir)).toEqual([]);
    expect(landed).toBe(3);
    // Every commit is the recipe's own: no worker committed in the source.
    expect(new Set(authors)).toEqual(new Set(['lane']));
  });

  it('(5) a lane change meeting an edit the user made outside the harness becomes a question linked to that task', async () => {
    const dir = project();
    warm(dir);
    // The user edits the same file in the source, outside any task.
    writeFileSync(join(dir, 'a.txt'), 'by the user\n');
    await run(dir, [{ file: 'a.txt', text: 'from A\n', ms: 1500 }]);
    const [qs] = await db.query<[{ tasks: unknown[] }[]]>('SELECT tasks FROM lane_question');
    const a = readFileSync(join(dir, 'a.txt'), 'utf8');
    rmSync(dir, { recursive: true, force: true });
    expect(a).toBe('by the user\n');
    expect(qs).toHaveLength(1);
    expect(qs[0].tasks).toHaveLength(1);
  });

  it('(6) an injected hand-back failure switches parallel off, drains, and files a repair task', async () => {
    const dir = project();
    warm(dir);
    // Source folder read-only: a hand-back cannot write, yet names no conflicting path.
    chmodSync(dir, 0o555);
    let cleared = false;
    const r = await run(
      dir,
      [
        { file: 'a.txt', text: 'from A\n', ms: 300 },
        { file: 'b.txt', text: 'from B\n', ms: 4000 },
      ],
      () => {
        if (!cleared && !parallelStatus(dir).parallel) (chmodSync(dir, 0o755), (cleared = true));
      },
    );
    chmodSync(dir, 0o755);
    const status = parallelStatus(dir);
    const b = readFileSync(join(dir, 'b.txt'), 'utf8');
    const repairs = (
      await db.query<[{ summary: string }[]]>(
        "SELECT summary FROM task WHERE string::contains(summary, 'Repair isolation recipe')",
      )
    )[0];
    rmSync(dir, { recursive: true, force: true });
    expect(r.spans.size).toBe(2);
    expect(status.parallel).toBe(false);
    expect(status.evidence ?? '').toContain('no conflicting path');
    expect(repairs).toHaveLength(1);
    // B was in flight when parallel went off: it still landed.
    expect(b).toBe('from B\n');
  });
});
