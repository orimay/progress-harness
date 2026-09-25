import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * A WORKER IS TOLD TO PARK WHAT IS NOT ITS TASK. User note on task c2ja7i211xg6orbk3r1j: the
 * Findings tab is of no use unless the agent is taught, in its prompt, to file findings. The brief
 * is built inside `harness.ts`, which imports `vscode`, so this reads the source (same shape as
 * `resume-brief.test.ts`); the `park` page itself is proved in `src/tracker/park-findings.test.ts`.
 */
const harness = readFileSync(join(import.meta.dirname, 'harness.ts'), 'utf8');

describe('the task worker brief teaches park', () => {
  it('names the park page, the kinds it takes, and that the user approves it', () => {
    const rule = /const parkRule =([\s\S]*?);\n/.exec(harness)?.[1] ?? '';
    expect(rule).toContain('{"page":"park","task":"<id>"');
    expect(rule).toContain('bug|failing-test|leftover|improvement|other');
    expect(rule).toContain('The user approves it into triage');
  });

  it('is in both the fresh brief and the resume brief', () => {
    expect(harness.match(/^\s+parkRule,$/gm)?.length).toBe(2);
  });
});
