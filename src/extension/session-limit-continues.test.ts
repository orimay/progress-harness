// oxlint-disable typescript/require-await -- a stand-in for an async port is `async` because the
// PORT is (`spawn` returns a promise), not because its body has anything to await.
import type { Surreal } from 'surrealdb';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { TaskRecord } from '../tracker/db/schema.ts';
import { createMemDb } from '../tracker/db/engine.ts';
import { getTask, insertTask, updateTaskFields } from '../tracker/db/tasks.ts';
import {
  clearAllSessionLimits,
  detectSessionLimit,
  limitHold,
  noteSessionLimit,
} from './session-limit.ts';
import { createTaskSupervisor, TaskSpawn } from './task-supervisor.ts';
import { slow } from '../test-scale.ts';

/**
 * RUNNING OUT OF TOKENS IS A TIMEOUT, AND A TIMEOUT IS NOT THE END OF THE TASK.
 *
 * USER MESSAGE, 2026-09-22: "if there's a timeout, we may try to continue same session after
 * timeout", and, asked which timeout that meant (question `q9137ud`): "it's about when we run out
 * of tokens. Then LLM says that we can continue at a specific time."
 *
 * So the timeout in question is the account cap — the CLI's own
 * `You've hit your session limit · resets 1:20am (Europe/Amsterdam)` — and the demand is that the
 * task the capped run was on is picked BACK UP once that stated instant has passed, rather than
 * being released, judged, diagnosed or parked on a question. The parts that do it already exist
 * (`session-limit.ts` holds the account and dates the hold from the CLI's own reset; `index.ts`
 * reads the cap off the run's tail before anything downstream can read the run as a fact about the
 * task, and wakes the lanes at the reset; `task-supervisor.ts` is resume-first). What did not exist
 * is a case that fails if any one of them stops doing it: the coverage in `session-limit.test.ts`
 * for the lane wiring is three `expect(src).toContain(…)` reads of `index.ts`, which would still
 * pass with the continuation broken.
 *
 * WHAT IS REAL HERE AND WHAT IS A STAND-IN. The supervisor is the real one, driven against the real
 * in-memory tracker, and the caps are recorded and read through the real `session-limit.ts`. The
 * double stands in for exactly one thing: the CLI process plus the `reportSessionLimit` read
 * `index.ts` performs on its output tail (`index.ts`, the task lane's spawn — a cap returns
 * `TaskSpawn.skipped` before the footprint is even interpreted). The wake timer itself lives in
 * `index.ts` behind the `vscode` import and cannot be executed from a unit test, so the last case
 * pins its wiring by reading the source; the two before it pin the behaviour by running it.
 *
 * THE CLOCK IS INJECTED rather than slept through: `LIMIT_WAIT_FLOOR_MS` is a minute, so a test
 * that waited for a hold to elapse would take one. `limitHold` takes `now` for this reason.
 */

/** Fixed zero vector on the schema's 384 dimensions — keeps these cases off the real embedder. */
const NO_EMBED = { embedding: Array.from({ length: 384 }, () => 0) };

/** The sentence measured in the wild on 2026-09-21, 22:24 (`.guide/harness.log`). */
const CAPPED_TAIL =
  'Running… \n\nYou’ve hit your session limit · resets 1:20am (Europe/Amsterdam)';

const PROFILE = 'work';
const MODEL = 'claude-opus-5';

function settle(ms = 60): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

/** Poll a condition inside the test only — the code under test is never polled by this. */
async function until(cond: () => boolean, ms = slow(5_000)): Promise<void> {
  const deadline = Date.now() + slow(ms);
  while (Date.now() < deadline) {
    if (cond()) return;
    await settle(25);
  }
}

/**
 * The task lane's spawn, as `index.ts` writes it, with the CLI replaced by a script: the first run
 * dies having printed the cap, every later one gets a turn. The cap is read off the tail and held
 * against the account exactly as `reportSessionLimit`/`holdAccount` do, and the lane declines
 * (`skipped`) without touching the task — which is the whole claim under test.
 */
function cappedFirstRun(startAt: number, finish: (id: TaskRecord['id']) => Promise<void>) {
  const served: { id: string; state: string; at: number }[] = [];
  let clock = startAt;
  let capsLeft = 1;
  return {
    /** Move the wall clock, the way the stated reset passing moves it in the real run. */
    advanceTo(at: number) {
      clock = at;
    },
    now: () => clock,
    served,
    spawn: async (task: TaskRecord): Promise<TaskSpawn> => {
      // `runnableFor` in `index.ts`: a lane whose account is held does not spawn into the wall, and
      // with no stand-in configured it has nothing else to run, so it skips without a worker.
      if (limitHold(PROFILE, MODEL, clock)) return TaskSpawn.skipped;
      served.push({ id: String(task.id), state: String(task.state), at: clock });
      if (capsLeft > 0) {
        capsLeft -= 1;
        // THE CAP IS READ FIRST, before the footprint is interpreted — `index.ts`, the task lane.
        const limit = detectSessionLimit(CAPPED_TAIL, clock);
        expect(limit).toBeDefined();
        noteSessionLimit({ profile: PROFILE, model: MODEL, limit: limit!, now: clock });
        return TaskSpawn.skipped;
      }
      // The continuation run gets its turn and finishes the task through the tracker, as a real
      // worker does. Without that the row stays servable and the lane rightly offers it forever.
      await finish(task.id);
      return TaskSpawn.worked;
    },
  };
}

let db: Surreal;
/** What the continuation run does to the task, as a real worker would: ends it on the tracker. */
const done = async (id: TaskRecord['id']): Promise<void> => {
  await updateTaskFields(db, id, { state: 'done' }, NO_EMBED);
};
/** Stopped in teardown as well as in the case: a supervisor left running by a FAILING assertion
 *  holds the live subscription open and faketest never exits, which reads as a wedged suite rather
 *  than as the one red case it is. */
let sup: undefined | ReturnType<typeof createTaskSupervisor>;

beforeEach(async () => {
  clearAllSessionLimits();
  ({ db } = await createMemDb(`harness-limit-continues_${Date.now()}`));
});

afterEach(async () => {
  await sup?.stop();
  sup = undefined;
  clearAllSessionLimits();
  await db.close();
});

describe('a run that ends because the account ran out of tokens', () => {
  it('leaves the task in progress and serves the SAME one again once the stated reset passes', async () => {
    // A worker was already partway through this task when the budget ran out: the row is
    // `in_progress` and carries what it had done. `started_at` is left unset so the resume is not
    // read as another window's fresh claim (`foreignFreshClaim`).
    const task = await insertTask(
      db,
      {
        title: 'a task a capped worker was partway through',
        summary: 'partway',
        state: 'in_progress',
        work_log: ['wired the reader, tests next'],
      },
      NO_EMBED,
    );
    const id = String(task.id);
    const lane = cappedFirstRun(Date.now(), done);

    sup = createTaskSupervisor({
      connect: () => Promise.resolve(db),
      spawn: lane.spawn,
    });
    sup.start();

    await until(() => lane.served.length === 1);
    expect(lane.served[0].id).toBe(id);

    // THE CAP IS ON THE ACCOUNT, AND IT NAMES WHEN IT LIFTS.
    const hold = limitHold(PROFILE, MODEL, lane.now());
    expect(hold).toBeDefined();
    expect(hold!.limit.kind).toBe('session');
    expect(hold!.limit.resetLabel).toContain('1:20am');
    expect(hold!.until).toBeGreaterThan(lane.now());

    // NOTHING WAS DECIDED ABOUT THE TASK. Not released, not parked on a question, not finished —
    // it is exactly the row the interrupted worker left, so the next run resumes rather than
    // restarts. The settle gives the lane room to do something wrong before this is read.
    await settle(300);
    const afterCap = await getTask(db, task.id);
    expect(afterCap?.state).toBe('in_progress');
    expect(afterCap?.questions ?? []).toHaveLength(0);
    expect(afterCap?.work_log ?? []).toHaveLength(1);
    // And it did not spin: a held account is not spawned into, however often the lane looks.
    expect(lane.served).toHaveLength(1);

    // THE STATED INSTANT PASSES — in the real run the wake timer fires here and calls `retry()`.
    lane.advanceTo(hold!.until + 1_000);
    expect(limitHold(PROFILE, MODEL, lane.now())).toBeUndefined();
    sup.retry();

    await until(() => lane.served.length === 2);
    expect(lane.served).toHaveLength(2);
    // THE SAME TASK, AND AS A RESUME: `index.ts` briefs a worker as a resume when the row it was
    // handed is already `in_progress`, so this is the same session continued and not a fresh start.
    expect(lane.served[1].id).toBe(id);
    expect(lane.served[1].state).toBe('in_progress');

    await sup.stop();
    sup = undefined;
  });

  it('hands a freshly claimed task back to the pool rather than failing it, and serves it again after the reset', async () => {
    // The other half: the cap lands on a task the lane had only just claimed, so the run never got
    // a turn at all. That claim must not stick as an unworked `in_progress` row, and the task must
    // not be counted against — it goes back to `open` and is picked up again when the budget is.
    const task = await insertTask(
      db,
      { title: 'a task claimed the moment the budget ran out', summary: 'claimed' },
      NO_EMBED,
    );
    const id = String(task.id);
    const lane = cappedFirstRun(Date.now(), done);

    sup = createTaskSupervisor({
      connect: () => Promise.resolve(db),
      spawn: lane.spawn,
    });
    sup.start();

    await until(() => lane.served.length === 1);
    expect(lane.served[0].id).toBe(id);
    expect(lane.served[0].state).toBe('open');

    await settle(300);
    const afterCap = await getTask(db, task.id);
    expect(afterCap?.state).toBe('open');
    expect(afterCap?.questions ?? []).toHaveLength(0);
    expect(lane.served).toHaveLength(1);

    const hold = limitHold(PROFILE, MODEL, lane.now());
    expect(hold).toBeDefined();
    lane.advanceTo(hold!.until + 1_000);
    sup.retry();

    await until(() => lane.served.length === 2);
    expect(lane.served[1].id).toBe(id);

    await sup.stop();
    sup = undefined;
  });
});

describe('the reset is what wakes the lanes', () => {
  const read = (f: string) => readFileSync(join(import.meta.dirname, f), 'utf8');

  it('holding an account arms a wake at the soonest reset, which looks again on every lane', () => {
    const src = read('index.ts');
    // `holdAccount` arms it, so every recorded cap has a wake behind it rather than only the ones
    // noticed on a spawn path that happens to remember.
    expect(src).toMatch(/function holdAccount\([\s\S]*?scheduleLimitWake\(\);/);
    // And the wake serves the work again rather than only repainting the board.
    expect(src).toMatch(/function scheduleLimitWake\(\)[\s\S]*?retryLanes\(s\);/);
    // Re-armed from inside itself, so the second capped account's reset is waited for too.
    expect(src).toMatch(/function scheduleLimitWake\(\)[\s\S]*?scheduleLimitWake\(\);\s*\}/);
  });
});
