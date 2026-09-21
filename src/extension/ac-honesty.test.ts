import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * THE TWO LANES STOP CHECKING THE SAME THING TWICE — and the seam between them is a PROMPT, on
 * purpose.
 *
 * USER RULING, 2026-09-21, translated: "the harness can run in any programming environment (or
 * even a non-programming one). Maybe some of it should be trusted to the worker — just write the
 * prompt so that it honestly says what it did and what the results were. It is unlikely to lie;
 * the requests just have to lead it to honest answers."
 *
 * So there is NO new mechanism here, and that is the decision: the harness works whatever the
 * project is, so it cannot own a suite to run on the worker's behalf. What it can do is ask for an
 * answer in a shape that is cheap to re-check — a `checked` the next reader can repeat and a
 * `result` that quotes what came back — and then tell the validator to re-run exactly that instead
 * of re-deriving it. Both halves are brief wording, so both are asserted on the source (the brief
 * builder is not exported and the host module cannot be imported without `vscode` — same approach
 * as `supervisor-wiring.test.ts`).
 *
 * What would fail here: someone softening the worker's side back to "say how you verified it"
 * (which is what produced `result: "works as expected"`), or putting "do NOT trust the task
 * worker" back on the validator's — the line that had it start every criterion from nothing.
 */
const harness = readFileSync(join(__dirname, 'harness.ts'), 'utf8');

describe('what the worker is asked to say about a criterion', () => {
  it('asks for the command and the output, not for a conclusion', () => {
    expect(harness).toContain('WHEN YOU CLAIM A CRITERION, claim only what you actually saw');
    expect(harness).toContain('written so the next reader can repeat it exactly');
    expect(harness).toContain('not your conclusion about it');
    // The counter-example is in the brief itself: the two shapes side by side are what make the
    // rule actionable for a worker that has just run a suite.
    expect(harness).toContain('not "tests pass" or "works as expected"');
  });

  it('gives an honest "I could not check this" a cheaper path than a fabricated pass', () => {
    expect(harness).toContain('do NOT dress it as a pass');
    expect(harness).toContain('nobody is penalised for it');
    expect(harness).toContain('[finding] AC<N> not verified');
  });

  it('reaches BOTH task briefs — a resumed worker files completions too', () => {
    expect(harness.match(/^\s+acHonestyRule,$/gm)).toHaveLength(2);
  });
});

describe('what the validator is asked to do with it', () => {
  it('re-runs the named check instead of inventing a second one', () => {
    expect(harness).toContain('Use that as a MAP, not as proof');
    expect(harness).toContain('RE-RUN the command it named');
    expect(harness).toContain('Do not invent a second way to check a criterion');
  });

  it('spends its own thinking on what the worker could not check', () => {
    expect(harness).toContain('whose check cannot be repeated');
    expect(harness).toContain('could NOT verify');
  });

  it('still treats a mismatch as the finding it is', () => {
    expect(harness).toContain('does not match what the command prints now is a gap');
    // And the old blanket distrust — what made the lane redo everything — survives only as the
    // comment explaining why it went, never as a line a validator is handed.
    const distrust = harness
      .split('\n')
      .filter(line => line.includes('Do NOT trust the task worker'));
    expect(distrust).toHaveLength(1);
    expect(distrust[0]?.trim().startsWith('//')).toBe(true);
  });
});
