import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

/** USER, 2026-10-28: plan before work, never bother the user to pick an approach, and never split
 * work so far that one go would have cost less. Design and sources: docs/planning-and-splitting.md. */
const harness = readFileSync(join(__dirname, 'harness.ts'), 'utf8');

describe('task worker brief', () => {
  it('makes non-trivial work planned silently', () => {
    expect(harness).toContain("'PLAN SILENTLY, ONCE: non-trivial work → files, steps, check per step; log it as one [decision]. ' +");
    expect(harness).toContain('Never ask user just to pick approach');
    expect(harness).toContain('Small clear task: just do it.');
  });

  it('splits only when pieces cost less than one go', () => {
    expect(harness).toContain('SPLIT ONLY WHEN PIECES COST LESS THAN ONE GO');
    expect(harness).toContain('Fits one run → do it whole, no children.');
  });

  it('plans a split one level deep, sibling order as depends edges', () => {
    expect(harness).toContain('ONE LEVEL AT A TIME: file direct children only; each child decides its own split.');
    expect(harness).toContain('{"page":"depends"}');
  });
});
