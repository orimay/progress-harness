import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * ONE FULL RUN PER ROUND, NOT ONE RUN PER ERROR. User message, 2026-10-21 (msg ydf5asqn): a worker
 * debugging runs a tool in full once and works from its saved output; a validator lists every
 * failure in its reject, so the next worker does not re-run the suite to find the next one.
 * Tokens over time. Brief wording, so asserted on the source (same approach as
 * `ac-honesty.test.ts`).
 */
const harness = readFileSync(join(__dirname, 'harness.ts'), 'utf8');

describe('task worker running tools to debug', () => {
  it('runs in full once, saves output, works from the file', () => {
    expect(harness).toContain('DEBUG RUN IN FULL ONCE');
    expect(harness).toContain('work from file, no re-run to see next error');
  });

  it('may stop at first error while fixing', () => {
    expect(harness).toContain('stop at first error');
  });

  it('iterates on affected tests only and leaves the full suite to the complete check', () => {
    expect(harness).toContain('AFFECTED TESTS ONLY');
    const rule = harness.slice(harness.indexOf('const debugRule ='), harness.indexOf("full suite = complete check"));
    for (const tool of ['vp ', 'vitest', '--changed', '--bail', 'npm ', 'jest']) expect(rule).not.toContain(tool);
    expect(harness).toContain('full suite = complete check');
    expect(harness).not.toContain('FULL run before complete');
  });

  it('reaches BOTH task briefs', () => {
    expect(harness.match(/^\s+debugRule,$/gm)).toHaveLength(2);
  });
});

describe('validator running the check', () => {
  it('runs it in full and lists every failure, not just the first', () => {
    expect(harness).toContain('CHECK RUN IN FULL ONCE');
    expect(harness).toContain('EVERY failure in reject');
  });
});
