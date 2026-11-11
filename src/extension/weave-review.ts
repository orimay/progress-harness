/**
 * The real weaver and resolution reviewer the task supervisor is given. Each is one agent run in
 * the lane's space; `run` is that run (the extension passes `runWorker`), returning its output.
 */
import type { LaneTask, ResolutionVerdict, WeaveRequest } from '../engine/lane-pool.ts';
import type { AcRef, ReviewPlan } from '../engine/resolution-review.ts';
import { RECIPE_BLOCK } from '../engine/parallel-brief.ts';

export type AgentRun = (brief: string, cwd: string) => Promise<string>;

const taskBlock = (t: LaneTask): string =>
  [`- ${t.id}`, ...(t.acs ?? []).map((a, i) => `    AC ${i + 1}: ${a}`)].join('\n');

const acLine = (a: AcRef): string =>
  `- ${a.task} AC ${a.ac}: ${a.text}${a.via ? ` (via ${a.via})` : ''}`;

export function weaveBrief(req: WeaveRequest): string {
  return [
    'WEAVER: change of these tasks no land clean. Same files touched by more than one. You make them fit.',
    'You in space dir. Fix conflict files only. Keep work of EVERY task below — no task lose its criteria.',
    'Read each task record first. Then merge. Then run tests that cover these files. No new feature. No other task.',
    '',
    'Conflict files:',
    req.paths,
    '',
    'Tasks met in conflict:',
    ...req.tasks.map(taskBlock),
    ...(req.gaps?.length
      ? ['', 'Last review sent it back. Close each gap:', ...req.gaps.map(g => `- ${g}`)]
      : []),
    '',
    "Never settle another lane's change outside this weave.",
    RECIPE_BLOCK,
    'Done when conflict gone and all listed criteria still hold. Then return.',
  ].join('\n');
}

export function reviewBrief(tasks: LaneTask[], plan: ReviewPlan): string {
  return [
    'RESOLUTION REVIEWER: weaver merged conflicting work of tasks below in this space. You judge. You read, run checks, never edit.',
    '',
    'Tasks involved:',
    ...tasks.map(taskBlock),
    '',
    'Judge each, with fresh proof you run yourself:',
    ...(plan.judge.length ? plan.judge.map(acLine) : ['- (none)']),
    ...(plan.promoted.length
      ? ['', 'Old proof went red here, judge hard:', ...plan.promoted.map(acLine)]
      : []),
    '',
    'Last line of your answer is ONE line: VERDICT then one JSON object, nothing after.',
    '  all hold: VERDICT {"accept":true}',
    '  some fail, weaver can fix: VERDICT {"accept":false,"gaps":["<criterion and what is wrong>"]}',
    '  one task own approved change cannot live with others: VERDICT {"accept":false,"incompatible":"<task id>"}',
    '  only user can decide: VERDICT {"accept":false,"ask":"<the question, options>"}',
  ].join('\n');
}

/** Last `VERDICT {...}` line of the output; none or unreadable is a reject with that gap. */
export function parseVerdict(out: string): ResolutionVerdict {
  const lines = out.split('\n').filter(l => /^\s*VERDICT\s*\{/.test(l));
  const last = lines.at(-1);
  if (!last) return { accept: false, gaps: ['reviewer gave no verdict line'] };
  try {
    const j = JSON.parse(last.replace(/^\s*VERDICT\s*/, '')) as Record<string, unknown>;
    const v: ResolutionVerdict = { accept: j.accept === true };
    if (Array.isArray(j.gaps)) v.gaps = j.gaps.map(String);
    if (typeof j.incompatible === 'string') v.incompatible = j.incompatible;
    if (typeof j.ask === 'string') v.ask = j.ask;
    return v;
  } catch {
    return { accept: false, gaps: ['reviewer verdict line was not readable'] };
  }
}

export const makeWeaver =
  (run: AgentRun) =>
  async (req: WeaveRequest): Promise<void> => {
    await run(weaveBrief(req), req.space);
  };

export const makeResolutionReviewer =
  (run: AgentRun) =>
  async (req: { tasks: LaneTask[]; space: string; plan: ReviewPlan }): Promise<ResolutionVerdict> =>
    parseVerdict(await run(reviewBrief(req.tasks, req.plan), req.space));
