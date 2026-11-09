/**
 * Brief blocks for parallel lanes. Shown only while parallel is on: a passing recipe and no
 * hand-back failure. Off = no lines, so a one-lane worker is not told about spaces it lacks.
 */
import { laneCapacity } from './isolation-recipe.ts';

export const PARALLEL_BLOCK =
  'PARALLEL LANE: other task workers run beside you, each in own space made from shared source. ' +
  'Your edits stay in your space until your task lands; then harness hands change back to source. ' +
  'Touch only files your task needs — wide edits meet other lanes and cost a weave.';

export const WEAVE_BLOCK =
  'WEAVE LANE: change that meets another lane is not lost. Weaver settles it against every task involved, ' +
  'one review judges result against all their criteria. Never settle another lane\'s change yourself.';

export function parallelBlocks(projectDir: string): string[] {
  return laneCapacity(projectDir, 2).lanes > 1 ? [PARALLEL_BLOCK, WEAVE_BLOCK] : [];
}
