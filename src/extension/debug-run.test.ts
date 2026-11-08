import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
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

/**
 * USER RULING 2026-11-08: brief text names no real tool — runner, flag or VCS command. Sources
 * change; the brief must hold for any project. Scans every string of the worker/validator brief
 * (comments stripped) and the worker agent file.
 */
const TOOL_NAMES = /\bvitest\b|\bvpx?\s+(test|check|run)\b|\bjest\b|\bnpx\b|\bnpm (run|test)\b|--bail\b|--changed\b|\bjj (commit|squash|describe|status|new|log)\b|\bgit (commit|status|add|diff|log)\b/;
const briefSource = harness
  .slice(harness.indexOf('  const roleLine ='), harness.indexOf('  const taskPart ='))
  .replace(/\/\*[\s\S]*?\*\//g, '')
  .replace(/^\s*\/\/.*$/gm, '');
const workerMd = readFileSync(join(__dirname, '..', 'agents', 'guide-worker.md'), 'utf8');

describe('brief names no real tool', () => {
  it('worker and validator brief strings', () => {
    expect(briefSource.length).toBeGreaterThan(5000);
    expect(briefSource.match(TOOL_NAMES)?.[0]).toBeUndefined();
  });
  it('worker agent file', () => {
    expect(workerMd.match(TOOL_NAMES)?.[0]).toBeUndefined();
  });
});

describe('step help names no real tool', () => {
  const cli = join(__dirname, '..', 'tracker', 'cli-main.ts');
  for (const page of ['complete', 'complete-acs', 'criteria', 'defer', 'contract', 'writing']) {
    it(page, () => {
      const r = spawnSync(process.execPath, [cli, 'step', JSON.stringify({ help: page })], { encoding: 'utf8', timeout: 60_000 });
      const out = r.stdout + r.stderr;
      expect(out.length).toBeGreaterThan(200);
      expect(out.match(TOOL_NAMES)?.[0]).toBeUndefined();
    }, 70_000);
  }
});
