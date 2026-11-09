/**
 * `parallel` page: the repair task's entry to the parallel guard. Read mode, re-run self-test to
 * switch it back on, record why it cannot work here, or edit the isolation recipe under self-test.
 */
import { type IsolationRecipe, loadRecipe } from '../engine/isolation-recipe.ts';
import { editRecipe, parallelStatus, recordImpossible, tryRepair } from '../engine/parallel-guard.ts';

export interface ParallelPageInput {
  repair?: boolean;
  impossible?: string;
  recipe?: unknown;
  reason?: string;
  /** What the verdict was judged on; a different one later lets the self-test run again. */
  project?: string;
}

export const PARALLEL_HELP =
  'PARALLEL = task lanes in own spaces, made and handed back by isolation recipe. Broken hand-back switches it off and files repair task.\n' +
  'READ: {"page":"parallel"} → on/off, evidence, repair task, impossible-verdict, recipe history.\n' +
  'REPAIR: {"page":"parallel","repair":true,"project":"<what you judged>"} → runs recipe self-test; pass = parallel on.\n' +
  'IMPOSSIBLE: {"page":"parallel","impossible":"<why>","project":"<what you judged>"} → shown, self-test not retried until recipe or project changes.\n' +
  'EDIT: {"page":"parallel","recipe":<body>,"reason":"<why>"} → applied only when its self-test passes; reason kept in history.';

export function runParallelPage(root: string, s: ParallelPageInput): number {
  const project = s.project ?? '';
  if (s.recipe !== undefined) {
    if (!s.reason?.trim()) return fail('"reason" missing: every recipe edit records why.');
    const r = editRecipe(root, s.recipe as IsolationRecipe, s.reason.trim());
    if (!r.ok) return fail(`recipe edit refused: self-test failed — ${r.failure}`);
    console.log(`✓ recipe applied; reason kept in history.`);
    return 0;
  }
  if (s.impossible !== undefined) {
    if (!s.impossible.trim()) return fail('"impossible" needs the reason parallel cannot work here.');
    recordImpossible(root, s.impossible.trim(), project);
    console.log('✓ impossible-verdict recorded; self-test is not retried until recipe or project changes.');
    return 0;
  }
  if (s.repair) {
    const r = tryRepair(root, project);
    if (!r.retried) return fail(`not retried: impossible-verdict holds — ${r.impossible}`);
    if (r.failure) return fail(`self-test failed, parallel stays off — ${r.failure}`);
    console.log('✓ self-test passed: parallel is on.');
    return 0;
  }
  const st = parallelStatus(root, s.project);
  // On only after a passing self-test on a readable recipe; guard off or verdict keeps it off.
  const recipe = loadRecipe(root);
  const on = st.parallel && !st.impossible && typeof recipe !== 'string' && st.setupCostMs !== undefined;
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

function fail(msg: string): number {
  console.log(`✗ ${msg}`);
  return 1;
}
