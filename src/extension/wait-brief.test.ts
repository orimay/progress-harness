import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * A TASK WORKER DEFERS INSTEAD OF WAITING. Msg 6iav0l36: workers' `sleep 60` hit Claude Code's
 * sleep guard, whose text points at Monitor (not a worker tool) and which no hook can rewrite.
 * Source-reading shape, because `harness.ts` imports `vscode`.
 */
const harness = readFileSync(join(import.meta.dirname, 'harness.ts'), 'utf8');

describe('the task worker brief says what to do instead of sleeping', () => {
  const rule = /const waitRule =([\s\S]*?);\n/.exec(harness)?.[1] ?? '';

  it('names the sleep guard refusal and sends the worker to defer', () => {
    expect(rule).toContain('Blocked: standalone sleep');
    expect(rule).toContain('ignore its Monitor hint');
    expect(rule).toContain('{"page":"defer","task":"<id>","until":"<ISO time>"');
    expect(rule).toContain('run_in_background');
  });

  it('is in the fresh and resume task briefs only', () => {
    expect(harness.match(/^\s+waitRule,$/gm)?.length).toBe(2);
  });
});
