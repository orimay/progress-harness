/**
 * What an earlier validator run on this task logged, for the validator that takes over — the
 * validate lane's twin of a task worker's resume brief. Task 7eq0bae6scx0cuuzdpqo, measured
 * 2026-10-18: three opencode validators ran out of budget mid-run and the fallback model redid each
 * pass from zero, 25% of all opencode validator tokens. The progress page marks a validating
 * task's entries `[validator]` (`src/tracker/step.ts`); only those are carried — the worker's lines
 * are a map the start page already prints, not proof.
 *
 * `fullLog` is the progress page's "Work log so far" block (`readFullLog` in `harness.ts`).
 * No validator line in it = nothing to hand on, ''.
 */
export function validatorResumePart(fullLog: string): string {
  const lines = fullLog
    .split('\n')
    .map(line => line.trim())
    .filter(line => /^\[[^\]]+\] \[validator\] /.test(line));
  if (lines.length === 0) return '';
  return [
    'EARLIER VALIDATOR RUN on this task stopped mid-run (model out of budget, or killed). What it established — settled, no redo:',
    ...lines.map(line => `  ${line}`),
    'Criteria it recorded on ac page show on start page as validator records — proven. Check ONLY what is left; still give every criterion its entry in your completion.',
  ].join('\n');
}
