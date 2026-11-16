/**
 * `parallel` page: the repair task's entry to the parallel guard. Read mode, re-run self-test to
 * switch it back on, record why it cannot work here, or edit the isolation recipe under self-test.
 */
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Surreal } from 'surrealdb';
import { type IsolationRecipe, loadRecipe } from '../engine/isolation-recipe.ts';
import { editRecipe, parallelStatus, recordImpossible, recordResearchCheck, recordResearchTask, tryRepair } from '../engine/parallel-guard.ts';
import { connectDb } from './db/daemon.ts';
import { insertTask } from './db/tasks.ts';

export interface ParallelPageInput {
  repair?: boolean;
  impossible?: string;
  recipe?: unknown;
  reason?: string;
}

export const PARALLEL_HELP =
  'PARALLEL = task lanes in own spaces, made and handed back by isolation recipe. Broken hand-back switches it off and files repair task.\n' +
  'READ: {"page":"parallel"} → on/off, evidence, repair task, impossible-verdict, recipe history.\n' +
  'REPAIR: {"page":"parallel","repair":true} → runs recipe self-test; pass = parallel on.\n' +
  'IMPOSSIBLE: {"page":"parallel","impossible":"<why>","recipe":<recipe you tried>} → tried recipe kept, verdict shown, self-test not retried until recipe or project changes.\n' +
  'EDIT: {"page":"parallel","recipe":<body>,"reason":"<why>"} → applied only when its self-test passes; reason kept in history.';

export function runParallelPage(root: string, s: ParallelPageInput): number {
  if (s.recipe !== undefined && s.impossible === undefined) {
    if (!s.reason?.trim()) return fail('"reason" missing: every recipe edit records why.');
    const r = editRecipe(root, s.recipe as IsolationRecipe, s.reason.trim());
    if (!r.ok) return fail(`recipe edit refused: self-test failed — ${r.failure}`);
    console.log(`✓ recipe applied; reason kept in history.`);
    return 0;
  }
  if (s.impossible !== undefined) {
    if (!s.impossible.trim()) return fail('"impossible" needs the reason parallel cannot work here.');
    recordImpossible(root, s.impossible.trim(), s.recipe as IsolationRecipe | undefined);
    console.log('✓ impossible-verdict recorded; self-test is not retried until recipe or project changes.');
    return 0;
  }
  if (s.repair) {
    const r = tryRepair(root);
    if (!r.retried) return fail(`not retried: impossible-verdict holds — ${r.impossible}`);
    if (r.failure) return fail(`self-test failed, parallel stays off — ${r.failure}`);
    console.log('✓ self-test passed: parallel is on.');
    return 0;
  }
  const st = parallelStatus(root);
  const recipe = loadRecipe(root);
  const on = parallelOn(root);
  const lines = [`parallel: ${on ? 'on' : 'off'}`];
  if (typeof recipe === 'string') lines.push(`recipe: ${recipe}`);
  if (st.setupCostMs !== undefined) lines.push(`setup cost per space: ${Math.round(st.setupCostMs)} ms (measured ${st.setupCostAt})`);
  if (st.impossible) lines.push(`impossible here: ${st.impossible}`);
  if (st.repairTask) lines.push(`repair task: ${st.repairTask}`);
  if (st.evidence) lines.push(`evidence:\n${st.evidence}`);
  for (const h of st.history) lines.push(`recipe edit ${h.at}: ${h.reason}`);
  console.log(lines.join('\n'));
  return 0;
}

/** On only after a passing self-test on a readable recipe; guard off or verdict keeps it off. */
function parallelOn(root: string): boolean {
  const st = parallelStatus(root);
  return st.parallel && !st.impossible && typeof loadRecipe(root) !== 'string' && st.setupCostMs !== undefined;
}

/** Where harness work is filed: the harness tree's own tracker. */
export interface HarnessTracker {
  root: string;
  open: () => Promise<Surreal>;
}

/**
 * Harness tree root: `GUIDE_HARNESS_ROOT`, else the `harness-root` file sync-installed writes
 * beside the installed bundle. Null when neither names a tracker folder.
 */
export function harnessTracker(): HarnessTracker | null {
  let root = process.env.GUIDE_HARNESS_ROOT?.trim();
  if (!root) {
    // argv[1] is the bundle only in the CLI; the extension host loads this chunk too, so the
    // module's own folder is checked as well.
    const dirs = [process.argv[1] ? dirname(process.argv[1]) : '', dirname(fileURLToPath(import.meta.url))];
    const marker = dirs.filter(Boolean).map(d => join(d, '..', 'harness-root')).find(m => existsSync(m));
    if (marker) root = readFileSync(marker, 'utf8').trim();
  }
  if (!root || !existsSync(join(root, '.guide'))) return null;
  const r = root;
  return { root: r, open: () => connectDb(r) };
}

export function sameDir(a: string, b: string): boolean {
  try {
    return realpathSync(a) === realpathSync(b);
  } catch {
    return a === b;
  }
}

/**
 * Router hook: in a tracker project (has `.guide`) with parallel off and no impossible-verdict,
 * files one research task deciding whether parallel can work here. Not refiled while it is live.
 * Parallel repair is harness work, so the task goes to the harness tracker; a project's own
 * backlog would bury it behind every older task while only one lane runs.
 * Every check's outcome lands in the state file as `researchCheck`.
 */
export async function ensureParallelResearch(
  db: Surreal,
  root: string,
  harness: HarnessTracker | null = harnessTracker(),
): Promise<void> {
  if (!existsSync(join(root, '.guide'))) return;
  const elsewhere = harness && !sameDir(harness.root, root) ? harness : null;
  const target = elsewhere ? await elsewhere.open() : db;
  try {
    recordResearchCheck(root, await researchOutcome(target, root, elsewhere !== null, elsewhere ? db : undefined));
  } finally {
    if (elsewhere) await target.close().catch(() => undefined);
  }
}

async function researchOutcome(db: Surreal, root: string, inHarness: boolean, project?: Surreal): Promise<string> {
  if (parallelOn(root)) return 'parallel on';
  const st = parallelStatus(root);
  if (st.impossible) return `impossible-verdict holds: ${st.impossible}`;
  if (st.researchTask) {
    // A task filed before the move to the harness tracker lives in the project's: live there counts too.
    for (const where of project ? [db, project] : [db]) {
      const [rows] = await where.query<[{ state: string }[]]>('SELECT state FROM type::record($id)', { id: st.researchTask });
      const state = rows?.[0]?.state;
      if (state && state !== 'done' && state !== 'archived') return `research live ${st.researchTask}`;
    }
  }
  const where = inHarness ? ` (project: ${root})` : '';
  const row = await insertTask(db, {
    summary: `Decide whether parallel lanes can work in ${inHarness ? root.split('/').pop() : 'this project'}`,
    title:
      `Parallel lanes are off in project ${root}. Find out whether task lanes can each get own space and hand work back safely.\n\n` +
      (inHarness ? `Run every parallel page with that project as working folder${where}.\n` : '') +
      'Write isolation recipe for this project and test it: {"help":"parallel"}.\n' +
      '- Works: EDIT page with recipe and reason (kept in history), then REPAIR page — self-test passes, parallel on.\n' +
      '- Cannot work: IMPOSSIBLE page with why and the recipe you tried. Not asked again until recipe or project changes.',
    verify: 'Parallel page reads on, or an impossible-verdict is recorded; recipe for the check is stored either way.',
    tags: ['parallel'],
  });
  recordResearchTask(root, String(row.id));
  return `filed ${String(row.id)}`;
}

function fail(msg: string): number {
  console.log(`✗ ${msg}`);
  return 1;
}
