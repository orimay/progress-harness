import type { Surreal } from 'surrealdb';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TaskRecord } from './db/schema.ts';
import { ArgvKind } from './argv.ts';
import { createMemDb } from './db/engine.ts';
import { insertTask } from './db/tasks.ts';
import { shortId } from './display.ts';
import { MACHINE, reviseRecipe } from './recipes/store.ts';
import { runStep } from './step.ts';

/**
 * A VACUOUS CHECK PROVES NOTHING: `! grep -q X /tmp/shared.log` passes whatever ran, and a check
 * reading a temp log it never wrote reads someone else's run. complete refuses both; a check
 * that writes its own log and reads it back still goes through.
 */

const ZERO_EMBEDDING = new Array<number>(384).fill(0);
const ROOT = mkdtempSync(join(tmpdir(), 'harness-vacuous-'));
writeFileSync(join(ROOT, 'thing.txt'), 'the thing\n');
const REFUSED = 'proves nothing on its own';

afterAll(() => rmSync(ROOT, { recursive: true, force: true }));

async function step(db: Surreal, payload: unknown): Promise<{ code: number; out: string }> {
  const out: string[] = [];
  const log = vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
    out.push(args.map(a => String(a)).join(' '));
  });
  const code = await runStep(db, JSON.stringify(payload), ArgvKind.requests);
  log.mockRestore();
  return { code, out: out.join('\n') };
}

function complete(sid: string, check: string) {
  return {
    page: 'complete',
    task: sid,
    request: 'the user asked for this change; ran the product and saw it do exactly that',
    guides: ['lane'],
    files: [],
    evidence: 'did the work and ran the check',
    check,
    acChecks: [
      {
        ac: 1,
        checked: check,
        result: 'exit 0, printed nothing',
        reachedFrom: 'src/extension/index.ts activate → code under test',
        accepted: 'ran it from the product entry point and saw it work',
        acceptedBy: 'run',
      },
    ],
  };
}

describe('complete refuses a vacuous check', () => {
  let db: Surreal;
  let sid: string;
  let task: TaskRecord;
  let savedRoot: string | undefined;

  beforeEach(async () => {
    savedRoot = process.env.GUIDE_PROJECT_ROOT;
    process.env.GUIDE_PROJECT_ROOT = ROOT;
    ({ db } = await createMemDb());
    await reviseRecipe(db, {
      op: 'guide:lane',
      scope: MACHINE,
      body: {
        paths: ['src'],
        carveOut: false,
        steps:
          'Start: fresh temp project. Drive: run the lane like the user does, from the command palette. Outcome: one change lands, board shows it. Pass: exactly one change. Fail: none or many. Traps: stale daemon. Fallback: walk stories through code, check edge tests.',
      },
      expect: 0,
      reason: 'test guide',
      source: 'user',
    });
    task = await insertTask(
      db,
      { title: 'the task', summary: 'the task', verify: 'it holds', acs: ['the thing reads well'] },
      { embedding: ZERO_EMBEDDING },
    );
    sid = shortId(task.id);
  });

  afterEach(async () => {
    await db.close();
    vi.restoreAllMocks();
    if (savedRoot === undefined) delete process.env.GUIDE_PROJECT_ROOT;
    else process.env.GUIDE_PROJECT_ROOT = savedRoot;
  });

  it.each([
    ['absence only', '! grep -q FAIL thing.txt'],
    ['absence only, chained', '! grep -q FAIL thing.txt && ! grep -q ERROR thing.txt'],
    ['foreign temp log', 'grep -q thing /tmp/shared.log'],
    ['foreign log via TMPDIR', 'grep -q thing "$TMPDIR/run.log"'],
  ])('refuses %s', async (_name, check) => {
    const { code, out } = await step(db, complete(sid, check));
    expect(code).not.toBe(0);
    expect(out).toContain(REFUSED);
  });

  it.each([
    ['a positive read', 'grep -q thing thing.txt'],
    ['absence beside a positive read', 'grep -q thing thing.txt && ! grep -q FAIL thing.txt'],
    ['a temp log the check writes itself', 'cat thing.txt > /tmp/own-run.log; grep -q thing /tmp/own-run.log'],
    ['a temp log written with tee', 'cat thing.txt | tee /tmp/own-tee.log && grep -q thing /tmp/own-tee.log'],
  ])('lets %s through', async (_name, check) => {
    const { out } = await step(db, complete(sid, check));
    expect(out).not.toContain(REFUSED);
  });
});
