import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { ArgvKind } from '../tracker/argv.ts';
import { createMemDb } from '../tracker/db/engine.ts';
import { runStep } from '../tracker/step.ts';

/**
 * A worker files every finding of a pass in ONE Bash command. The first `extend` hands the task
 * back and the lane stops the worker, so each finding filed in its own call cost a full restart of
 * the parent — 16.7% of all tokens in 10h, measured 2026-10-12 (task ymgzpihg5uqsi5669oos).
 */
const harness = readFileSync(join(__dirname, 'harness.ts'), 'utf8');

describe('filing a pass of findings', () => {
  it('is taught in the task worker brief', () => {
    expect(harness).toContain(
      "'FINDINGS: finish whole pass first, then file EVERY finding of it in ONE Bash command — ' +",
    );
    expect(harness).toContain("'First extend stops run: finding left for later call costs whole restart of task.'");
  });

  it('is taught on the rendered extend help', async () => {
    const { db } = await createMemDb();
    const out: string[] = [];
    const log = vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
      out.push(args.map(a => String(a)).join(' '));
    });
    await runStep(db, JSON.stringify({ help: 'extend' }), ArgvKind.requests);
    log.mockRestore();
    await db.close();
    const text = out.join('\n').replace(/\n/g, ' ');
    expect(text).toContain('FINDINGS OF ONE PASS GO IN ONE BASH COMMAND: finish pass first');
    expect(text).toContain('First extend stops your run');
  });
});

/** Parents filed one child per run (measured 2026-10-28: 34 parents took 4+ rounds of a
 * single extend each), each round a full restart. The brief makes them plan every child first. */
describe('planning children', () => {
  it('task worker brief says to file every child in one Bash command', () => {
    expect(harness).toContain('PLAN ALL CHILDREN FIRST');
    expect(harness).toContain('file them ALL in ONE Bash command');
    expect(harness).not.toContain('CHILD TASKS, one call each');
  });
});
