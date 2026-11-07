import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { helpTopicNames } from '../tracker/step.js';

/**
 * ACCEPTANCE CRITERIA ARE THE SPEC, WRITTEN FIRST, AND ADDED TO AS THE WORK FINDS MORE.
 *
 * USER RULING, 2026-09-21: "coming up with ACs ahead of time is a nice thing, just also allow to
 * add new ones, as they may get discovered in the process of creation, as if it was TDD in a way,
 * where we first add specs, and then make sure we comply. This must be a part of prompts, to never
 * miss it on any stage where it is needed, but properly organized, if needed, to not blow prompts."
 *
 * The shape that ruling asked for is what this file guards: the doctrine in ONE place (the
 * tracker's `criteria` help topic) and a SHORT pointer at every stage that needs it — the task
 * brief, the resumed-task brief, the triage brief (which shares the fresh tail), the validator's
 * brief, and the three AC-taking pages. What would fail here: someone copying the doctrine into a
 * brief (the drift this organisation avoids), dropping the pointer from a stage, or removing the
 * validator's "an appended criterion is binding" clause — without which a worker that files its
 * discoveries gets punished for it and stops filing them.
 */
const harness = readFileSync(join(__dirname, 'harness.ts'), 'utf8');
const step = readFileSync(join(__dirname, '..', 'tracker', 'step.ts'), 'utf8');

describe('the doctrine itself', () => {
  it('is a real, reachable help topic', () => {
    expect(helpTopicNames()).toContain('criteria');
  });

  it('says the spec comes first and names where criteria are written', () => {
    expect(step).toContain('ACCEPTANCE CRITERIA ARE SPEC, and spec comes FIRST');
    expect(step).toContain('WHERE THEY ARE WRITTEN');
    // Each criterion has to carry its own proof, or the completion gate has nothing to check.
    expect(step).toContain('single checkable statement that names what would PROVE it');
  });

  it('makes a mid-work discovery an APPEND, not a rewrite or a drop', () => {
    expect(step).toContain('NEW ONES GET DISCOVERED WHILE WORK HAPPENS');
    expect(step).toContain('APPEND it the moment you see it');
    expect(step).toContain('NEVER DROP CRITERION TO MAKE COMPLETION PASS');
    // And the legal use of `acDrops` is named in the same breath, so the rule does not read as
    // "the field is forbidden" — it is for scope that was never the task's, not for a criterion
    // the worker could not satisfy.
    expect(step).toContain('MIS-SCOPED');
  });

  it('makes an ordering criterion check the named tasks\' state before demanding edges', () => {
    // The Storydeck audit ACs demanded depends-edges over a whole planned graph without looking
    // at which nodes had already finished, so the tracker refused half of them.
    expect(step).toContain('AN AC THAT ORDERS WORK');
    expect(step).toContain('name the already-done ones as satisfied up front');
  });

  it('is listed in the page index every task and triage brief already carries', () => {
    expect(step).toContain(
      "['criteria', 'Acceptance criteria as spec: written first, appended when discovered']",
    );
  });
});

describe('the stages that point at it', () => {
  it('reaches the fresh, resumed AND triage task briefs', () => {
    // Two tails hold it; the fresh one is also what a TRIAGE worker is briefed with, which is the
    // stage that writes the criteria in the first place.
    expect(harness.match(/^\s+criteriaRule,$/gm)).toHaveLength(2);
    expect(harness).toContain('ACCEPTANCE CRITERIA ARE SPEC, AND THEY COME FIRST');
    expect(harness).toContain('Full rule, including what "acDrops" is actually for');
    // The ordering half: a criterion naming tasks to wait on has to know which are already done.
    expect(harness).toContain('An AC that ORDERS work');
    expect(harness).toContain('a wait on an already-done task holds nothing until it reopens');
  });

  it('keeps the brief a pointer rather than a copy of the topic', () => {
    // The brief says what changes a worker's behaviour and hands off the rest. If the long prose
    // starts appearing in both files, the two copies drift and the worker obeys whichever it read
    // last — the same reason `writingRule` is a pointer.
    expect(harness).not.toContain('WHERE THEY ARE WRITTEN');
    expect(harness).not.toContain('NEW ONES GET DISCOVERED WHILE WORK HAPPENS');
  });

  it('tells the validator an appended criterion is binding', () => {
    expect(harness).toContain('Judge the criteria the task carries NOW, including any APPENDED');
    expect(harness).toContain('not a moved goalpost');
    // The mirror case: a criterion that disappeared to make the completion fit.
    expect(harness).toContain('dropped to make this completion pass');
  });

  it('points at the topic from every AC-taking page', () => {
    // `ac` (recording checks), `revise` (the write path) and `extend` (a child filed with none).
    const pointers = step.split('\n').filter(line => line.includes('{"help":"criteria"}'));
    expect(pointers.length).toBeGreaterThanOrEqual(3);
    expect(step).toContain(
      '\'This page takes NO "acs", so child is filed with nothing to verify it against',
    );
  });
});
