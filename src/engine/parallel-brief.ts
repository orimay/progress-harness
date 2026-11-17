/**
 * Brief blocks for parallel lanes. Shown only while parallel is on: a passing recipe and no
 * hand-back failure. Off = no lines, so a one-lane worker is not told about spaces it lacks.
 */
import { laneCapacity } from './isolation-recipe.ts';
import { parallelStatus } from './parallel-guard.ts';

export const PARALLEL_BLOCK =
  'PARALLEL LANE: other task workers run beside you, each in own space made from shared source. ' +
  'Your space = dir you start in. Work there only. ' +
  'Your edits stay in your space until your task lands; then harness hands change back to source. ' +
  'Touch only files your task needs — wide edits meet other lanes and cost a weave.';

export const RECIPE_BLOCK =
  'RECIPE: spaces made and handed back by steps in .guide/isolation-recipe.json. Yours to improve. ' +
  'Step slow, wrong or broken: fix it, see {"help":"parallel"}. Edit must pass self-test.';

export const VALIDATE_LANE_BLOCK =
  'LANE TASK: its change lives in lane space, lands in shared source only after you approve. ' +
  'Validate change in lane space. Never reject only because change is not in project tree or installed build yet; ' +
  'rejected space is kept for task next run, nothing redone.';

export function parallelBlocks(projectDir: string, role: 'task' | 'validate' = 'task'): string[] {
  if (laneCapacity(projectDir, 2).lanes > 1)
    return role === 'validate' ? [VALIDATE_LANE_BLOCK] : [PARALLEL_BLOCK, RECIPE_BLOCK];
  const impossible = parallelStatus(projectDir).impossible;
  return impossible ? [`ONE LANE: parallel lanes cannot work here — ${impossible}`] : [];
}
