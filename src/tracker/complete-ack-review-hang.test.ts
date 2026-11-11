import type { Surreal } from 'surrealdb';
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ArgvKind } from './argv.ts';
import { createMemDb } from './db/engine.ts';
import { insertTask } from './db/tasks.ts';
import { shortId } from './display.ts';
import { SEED } from './recipes/seed.ts';
import { runStep } from './step.ts';

/**
 * A COMPLETE WHOSE CHECK IS HEAVY ANSWERS EVEN WHILE ANOTHER PROCESS HOLDS THE HEAVY-CHECK SLOT.
 *
 * Task e2kun8ctzx7hx4rrkw9e, 2026-11-08: `guide step - < complete.json` (acknowledgeReview +
 * acChecks, check running `vp test`) hung five times for 230s with no output and no child. The
 * check waited on the machine-wide heavy slot (heavy-slot.ts), silently and without bound, while
 * another lane held it. The holder here is a real live process that dies on its own after
 * HOLDER_S seconds, so the old code finishes eventually and the test fails on time, not by hanging.
 */

const ZERO_EMBEDDING = new Array<number>(384).fill(0);
const RUNNER = SEED.testRunners[0]!;
const HOLDER_S = 8;

async function step(db: Surreal, payload: unknown): Promise<{ code: number; out: string }> {
  const out: string[] = [];
  const log = vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
    out.push(args.map(a => String(a)).join(' '));
  });
  try {
    const code = await runStep(db, JSON.stringify(payload), ArgvKind.requests);
    return { code, out: out.join('\n') };
  } finally {
    log.mockRestore();
  }
}

describe('complete carrying acknowledgeReview and acChecks, heavy slot held elsewhere', () => {
  let db: Surreal;
  let root: string;
  let holder: number;
  const saved: Record<string, string | undefined> = {};
  const env = (k: string, v: string | undefined) => {
    if (!(k in saved)) saved[k] = process.env[k];
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  };

  beforeEach(async () => {
    root = mkdtempSync(join(tmpdir(), 'guide-ack-hang-'));
    const bin = join(root, 'bin');
    mkdirSync(bin);
    writeFileSync(
      join(bin, RUNNER),
      '#!/bin/sh\necho "Test Files  1 passed (1)"\necho "Tests  1 passed (1)"\n',
    );
    chmodSync(join(bin, RUNNER), 0o755);
    const slots = join(root, 'slots');
    mkdirSync(slots);
    // A grandchild, so init reaps it when it ends: an unreaped child of this blocked thread would
    // stay a zombie that `kill(pid, 0)` still reports alive.
    holder = Number(
      execFileSync('sh', ['-c', `sleep ${HOLDER_S} >/dev/null 2>&1 & echo $!`], {
        encoding: 'utf8',
      }).trim(),
    );
    writeFileSync(join(slots, 'slot-0.lock'), String(holder));
    env('GUIDE_PROJECT_ROOT', root);
    env('GUIDE_HEAVY_SLOT_DIR', slots);
    env('GUIDE_HEAVY_SLOT_HELD', undefined);
    // A worker shell running this test carries its own run's state; the step under test must not read it.
    for (const k of [
      'GUIDE_CONTEXT_FILE',
      'GUIDE_TASK_ID',
      'GUIDE_STEP_LOG',
      'GUIDE_LANE_RULES',
      'GUIDE_DB_DIR',
    ])
      env(k, undefined);
    env('GUIDE_HEAVY_SLOT_WAIT_MS', '500');
    env('PATH', `${bin}:${process.env.PATH}`);
    ({ db } = await createMemDb());
  });

  afterEach(async () => {
    try {
      process.kill(holder);
    } catch {
      // ended already
    }
    await db.close();
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  it('answers within seconds and names who holds the slot', async () => {
    const task = await insertTask(
      db,
      {
        title: 'spacing',
        summary: 'spacing',
        verify: 'it matches',
        acs: ['Spacing matches'],
      } as never,
      { embedding: ZERO_EMBEDDING },
    );
    const sid = shortId(task.id);
    await step(db, { page: 'start', task: sid });
    const check = `cd ${root} && ${RUNNER} run a.test.ts </dev/null`;
    const payload = {
      page: 'complete',
      files: [],
      task: sid,
      acknowledgeReview: true,
      evidence: 'Measured **all** screens.\n- one\n- two',
      check,
      acChecks: [
        {
          ac: 1,
          checked: check,
          result: '1 file, 1 test passed',
          reachedFrom: 'app/main → Events page',
        },
      ],
    };
    const t0 = Date.now();
    await step(db, payload); // first send may stop on end rules; the re-send reaches the check
    const { out } = await step(db, payload);
    const elapsed = Date.now() - t0;
    expect(elapsed).toBeLessThan((HOLDER_S - 3) * 1000);
    expect(out).toContain(String(holder));
    expect(out).toMatch(/heavy/i);
  }, 60_000);
});
