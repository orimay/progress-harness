// oxlint-disable typescript/require-await -- see below
// A test double that stands in for an async port is `async` because the PORT is — `spawn`,
// `judge`, `taskState`, `query` all return promises — not because it has anything to await. The
// rule reads the body and cannot see the contract; a forgotten await is still caught by
// `no-floating-promises`, which stays on.
import type { Surreal } from 'surrealdb';
import { spawnSync } from 'node:child_process';
import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { RECIPE_PATH } from '../engine/isolation-recipe.ts';
import { parallelBlocks } from '../engine/parallel-brief.ts';
import { parallelStatus, recordImpossible, recordSetupCost, reportHandBackFailure } from '../engine/parallel-guard.ts';
import { slow } from '../test-scale.ts';
import { createMemDb } from '../tracker/db/engine.ts';
import {
  answerTask,
  appendWorkLog,
  getTask,
  insertTask,
  LIVE_TASKS_QUERY,
  nextLeaf,
  resumableTask,
  updateTaskFields,
} from '../tracker/db/tasks.ts';
import {
  countSameWay,
  endedWay,
  SAME_WAY_EXITS_BEFORE_THE_USER,
  sameWayQuestion,
  type SameWayStreaks,
} from './same-way-exits.ts';
import { createTaskSupervisor, TaskSpawn, TaskState } from './task-supervisor.ts';
import { aliveClaims, claimWorker, stopWorkersFor, type WorkerClaim } from './worker-registry.ts';
import { spawnOfShape, WorkerShapes } from './worker-shapes.ts';

/**
 * What these cases pin is the behaviour the user asked for and the button model could not give: a
 * task worker runs BECAUSE a servable task exists. Both halves are exercised against a real store
 * — the backlog SELECT (tasks that existed before the supervisor started) and the LIVE SELECT (a
 * task created, or UNBLOCKED, afterwards by someone else on the same connection) — and every case
 * also watches the one-at-a-time invariant, because a supervisor that spawns correctly but twice
 * is the same bug in a different costume.
 *
 * "Servable" is not re-defined here either: the last cases assert the supervisor serves exactly
 * what the tracker's own router would — RESUME the in-progress task first (the router's `active`
 * branch), then the next open leaf (`nextLeaf`, the tracker's own next-task walk). So a task that
 * is blocked, or parked on an unanswered question, is never handed to a worker; a task left
 * `in_progress` by an interrupted worker IS — it is this lane's whole reason for existing.
 *
 * There is no tick to disable any more (task e8psvvpneuj8kpyyx6bx): the supervisor holds no timer
 * at all, so a spawn can only have come from the plain SELECT at start or from the live
 * subscription — a passing case cannot be a poll in disguise, because there is nothing to poll.
 */

/** Fixed zero vector on the schema's 384 dimensions — keeps these cases off the real embedder. */
const NO_EMBED = { embedding: Array.from({ length: 384 }, () => 0) };

/** Live notifications arrive on the connection's own turn; give them a bounded moment to land. */
function settle(ms = 400): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

/** Poll a condition inside the test only — the code under test is never polled by this. */
async function until(cond: () => boolean | Promise<boolean>, ms = slow(5_000)): Promise<void> {
  const deadline = Date.now() + slow(ms);
  while (Date.now() < deadline) {
    if (await cond()) return;
    await settle(25);
  }
}

/** The lane's "nobody could rule on this, I am waiting" line, out of every detail it reported. */
function waitLine(details: string[]): string | undefined {
  return details.find(d => d.includes('no supervisor ruling'));
}

let db: Surreal;

beforeEach(async () => {
  ({ db } = await createMemDb(`harness-task-sup_${Date.now()}`));
});

afterEach(async () => {
  await db.close();
});

/** A spawn stand-in that records what it was handed and how many ran at once. */
function recorder(opts: { work?: boolean; delayMs?: number } = {}) {
  const seen: string[] = [];
  let inFlight = 0;
  let maxInFlight = 0;
  const spawn = async (task: { id: unknown }): Promise<TaskSpawn> => {
    inFlight += 1;
    maxInFlight = Math.max(maxInFlight, inFlight);
    seen.push(String(task.id));
    try {
      await settle(opts.delayMs ?? 60);
      // A real task worker completes (or parks) its one task through the tracker; do the same, or
      // the task stays servable and the supervisor would rightly keep offering the same row.
      if (opts.work !== false)
        await updateTaskFields(db, task.id as never, { state: 'done' }, NO_EMBED);
      return TaskSpawn.worked;
    } finally {
      inFlight -= 1;
    }
  };
  return {
    spawn,
    seen,
    get maxInFlight() {
      return maxInFlight;
    },
  };
}

describe('task supervisor — spawned by a servable task, not by a button', () => {
  it('works a backlog that existed before it started (the SELECT half), one worker per task', async () => {
    const first = await insertTask(db, { title: 'first open task', summary: 'first' }, NO_EMBED);
    const second = await insertTask(db, { title: 'second open task', summary: 'second' }, NO_EMBED);
    const rec = recorder();

    const sup = createTaskSupervisor({
      connect: () => Promise.resolve(db),
      spawn: rec.spawn,
    });
    sup.start();

    await until(() => rec.seen.length === 2);
    // The router's own order, each exactly once: one task per worker.
    expect(rec.seen).toEqual([String(first.id), String(second.id)]);
    expect(rec.maxInFlight).toBe(1);
    await until(() => sup.state() === TaskState.idle);
    expect(sup.state()).toBe(TaskState.idle);
    expect(await nextLeaf(db)).toBeNull();

    await sup.stop();
  });

  it('spawns on a task created later with no button and no tick (the LIVE SELECT half)', async () => {
    const rec = recorder();
    const sup = createTaskSupervisor({
      connect: () => Promise.resolve(db),
      spawn: rec.spawn,
    });
    sup.start();
    await until(() => sup.state() === TaskState.idle);
    expect(rec.seen).toEqual([]);

    // Written by "somebody else" on the tracker — nothing calls the supervisor.
    const arrived = await insertTask(
      db,
      { title: 'a task filed later', summary: 'later' },
      NO_EMBED,
    );

    await until(() => rec.seen.length === 1);
    expect(rec.seen).toEqual([String(arrived.id)]);
    expect(rec.maxInFlight).toBe(1);

    await sup.stop();
  });

  it('spawns when an existing task becomes servable by an UPDATE (a blocker finishing)', async () => {
    // The blocker is in_progress AND parked on an unanswered question. Under resume-first an
    // in_progress task alone would be served immediately, so the parked question is what keeps it
    // out of selection while it still blocks `waiting` — the same parked-gate the router applies.
    const blocker = await insertTask(
      db,
      {
        title: 'the blocker',
        summary: 'blocker',
        state: 'in_progress',
        questions: [{ id: 'qblk', ask: 'blocked on what?', verify: 'the user decides' }],
      },
      NO_EMBED,
    );
    const waiting = await insertTask(
      db,
      {
        title: 'waiting on the blocker',
        summary: 'waiting',
        blocked_by: [blocker.id],
      },
      NO_EMBED,
    );
    const rec = recorder();
    const sup = createTaskSupervisor({
      connect: () => Promise.resolve(db),
      spawn: rec.spawn,
    });
    sup.start();
    await until(() => sup.state() === TaskState.idle);
    // Nothing servable: the only open task is blocked, and the blocker is both in_progress (not an
    // open leaf) and parked on the question, so it is not a resume target either.
    expect(rec.seen).toEqual([]);

    await updateTaskFields(db, blocker.id, { state: 'done' }, NO_EMBED);

    await until(() => rec.seen.length === 1);
    expect(rec.seen).toEqual([String(waiting.id)]);
    expect(rec.maxInFlight).toBe(1);

    await sup.stop();
  });

  it('never runs two task workers at once, however many tasks land mid-run', async () => {
    await insertTask(db, { title: 'the one already open', summary: 'already' }, NO_EMBED);
    const rec = recorder({ delayMs: 250 });
    const sup = createTaskSupervisor({
      connect: () => Promise.resolve(db),
      spawn: rec.spawn,
    });
    sup.start();

    await until(() => rec.seen.length === 1);
    expect(sup.state()).toBe(TaskState.working);
    // Three tasks filed while a worker is in flight: each fires the live subscription.
    await insertTask(db, { title: 'arrival A', summary: 'A' }, NO_EMBED);
    await insertTask(db, { title: 'arrival B', summary: 'B' }, NO_EMBED);
    await insertTask(db, { title: 'arrival C', summary: 'C' }, NO_EMBED);

    await until(() => rec.seen.length === 4, 8_000);
    expect(rec.seen).toHaveLength(4);
    expect(new Set(rec.seen).size).toBe(4);
    expect(rec.maxInFlight).toBe(1);

    await sup.stop();
  });

  it('marks the task in_progress AT DISPATCH, before the worker gets anywhere near it', async () => {
    // The reported contradiction: the board says "task worker on <id>" and the Tasks tab shows
    // nothing in progress, because the claim used to wait for the worker's own {"page":"start"} —
    // a subprocess boot and several turns later (measured at six minutes on 59gzbw4ch76qw3y3uh1a).
    const task = await insertTask(
      db,
      { title: 'a task about to be dispatched', summary: 'dispatch' },
      NO_EMBED,
    );
    let stateAtSpawn: string | undefined;
    const sup = createTaskSupervisor({
      connect: () => Promise.resolve(db),
      spawn: async row => {
        stateAtSpawn = (await getTask(db, row.id as never))?.state;
        await updateTaskFields(db, row.id as never, { state: 'done' }, NO_EMBED);
        return TaskSpawn.worked;
      },
    });
    sup.start();

    await until(() => stateAtSpawn !== undefined);
    expect(stateAtSpawn).toBe('in_progress');
    await sup.stop();
    expect(String(task.id)).toBeTruthy();
  });

  it('holds the next spawn while the machine is busy, and spawns once it is not', async () => {
    await insertTask(db, { title: 'a task on a busy machine', summary: 'busy' }, NO_EMBED);
    const rec = recorder();
    let busy = true;
    const sup = createTaskSupervisor({
      connect: () => Promise.resolve(db),
      spawn: rec.spawn,
      loadHold: () => (busy ? { load: 130, threshold: 15, running: 1 } : null),
      exclusiveRecheckMs: 50,
    });
    sup.start();

    await until(() => sup.state() === TaskState.held);
    await settle(200);
    expect(rec.seen).toHaveLength(0);
    busy = false;
    await until(() => rec.seen.length === 1);
    expect(rec.seen).toHaveLength(1);

    await sup.stop();
  });

  it('a busy-machine hold is said once, not again on every new load reading', async () => {
    await insertTask(db, { title: 'a task on a load that moves', summary: 'moving load' }, NO_EMBED);
    const rec = recorder();
    let load = 40;
    const said: string[] = [];
    const sup = createTaskSupervisor({
      connect: () => Promise.resolve(db),
      spawn: rec.spawn,
      loadHold: () => ({ load: load++, threshold: 15, running: 1 }),
      exclusiveRecheckMs: 20,
      onState: (_s, detail) => said.push(detail),
    });
    sup.start();
    await until(() => load > 45);
    expect(said.filter(d => d.includes('machine busy'))).toHaveLength(1);
    await sup.stop();
  });

  it('a long pending wait does not swallow a sooner busy re-check: a ready task is picked up once the machine frees', async () => {
    const other = await insertTask(
      db,
      { title: 'another lane just claimed this', summary: 'foreign' },
      NO_EMBED,
    );
    await updateTaskFields(
      db,
      other.id,
      { state: 'in_progress', started_at: new Date() } as never,
      NO_EMBED,
    );
    const rec = recorder();
    let busy = false;
    const sup = createTaskSupervisor({
      connect: () => Promise.resolve(db),
      spawn: rec.spawn,
      loadHold: () => (busy ? { load: 130, threshold: 15, running: 1 } : null),
      exclusiveRecheckMs: 50,
    });
    sup.start();
    // Held on the fresh foreign claim: a re-check is now pending for the whole grace window.
    await until(() => sup.state() === TaskState.held);

    await insertTask(db, { title: 'ready behind it', summary: 'ready' }, NO_EMBED);
    busy = true;
    await updateTaskFields(db, other.id, { state: 'done' }, NO_EMBED);
    await settle(300);
    expect(rec.seen).toHaveLength(0);

    busy = false;
    await until(() => rec.seen.length === 1, 2_000);
    expect(rec.seen).toHaveLength(1);
    await sup.stop();
  });

  it('hands the claim BACK when no worker could be started — a hold nobody holds is worse', async () => {
    const task = await insertTask(
      db,
      {
        title: 'a task the unconfigured lane cannot run',
        summary: 'unconfigured',
      },
      NO_EMBED,
    );
    const sup = createTaskSupervisor({
      connect: () => Promise.resolve(db),
      spawn: () => Promise.resolve(TaskSpawn.skipped),
    });
    sup.start();

    await until(() => sup.state() === TaskState.held);
    expect((await getTask(db, task.id))?.state).toBe('open');

    await sup.stop();
  });

  it('serves a task no worker moves straight again — the judge ruled, there is nothing to sit out', async () => {
    // THE CAP IS GONE (user ruling, 2026-09-20: it decided nothing and only put sticks in the
    // wheels) AND SO IS THE BACKOFF THAT REPLACED IT (2026-09-21: "what is the backoff for? What
    // does it decide at all? Skip some time so that — what?"). What used to happen here: two
    // attempts, then `held` forever; then: the same task served again, later and later each time,
    // against the same wall. What happens now: `stalled` means the host has ALREADY put the exit to
    // the judge, which wrote the next worker a handoff onto the task — so the next run has
    // something the last one did not, and making it wait for that would only be spending time.
    await insertTask(db, { title: 'a task nobody manages to finish', summary: 'stuck' }, NO_EMBED);
    const seen: string[] = [];
    const states: string[] = [];
    const sup = createTaskSupervisor({
      connect: () => Promise.resolve(db),
      // A real session that read the work page and returned — the host reports that as `stalled`.
      // The sleep is what a real spawn is: a process, not a resolved promise. Without it this
      // test's own polling never gets a turn.
      spawn: async task => {
        seen.push(String(task.id));
        await settle(5);
        return spawnOfShape(WorkerShapes.readOnly);
      },
      onState: state => states.push(state),
    });
    sup.start();

    await until(() => seen.length >= 5, 8_000);
    expect(seen.length).toBeGreaterThanOrEqual(5);
    // Never `held`: nothing about this needs a human, and nothing is given up on.
    expect(states).not.toContain(TaskState.held);

    await sup.stop();
  });

  it('waits — flatly, once — only when NO ruling could be made about the exit', async () => {
    // `deferred` is the one case left: no judge could be reached, or its answer could not be read.
    // Nothing was decided, so nothing about the task changed, and the lane says exactly that
    // rather than implying the task is at fault.
    await insertTask(db, { title: 'nobody could rule on this one', summary: 'stuck' }, NO_EMBED);
    const details: string[] = [];
    const sup = createTaskSupervisor({
      connect: () => Promise.resolve(db),
      spawn: () => Promise.resolve(TaskSpawn.deferred),
      onState: (_state, detail) => details.push(detail),
    });
    sup.start();

    await until(() => details.some(d => d.includes('no supervisor ruling')));
    const line = details.find(d => d.includes('no supervisor ruling'))!;
    expect(line).toContain('came back with nothing');
    expect(line).toContain('trying it again in');
    // Waiting, not given up on, and not a hold a human has to clear — and NOT idle either: the
    // board painted "watching for work" here over a tracker full of open tasks (user, 2026-09-21).
    expect(sup.state()).toBe(TaskState.supervised);

    await sup.stop();
  });

  it('does NOT give up on a task that was served with other tasks in between (the observed hold)', async () => {
    // THE REGRESSION. Observed 2026-09-15 in the extension log:
    //   task supervisor: held — task:jt19978c7ddrw7ji82qk is still servable after 3 attempts
    // reached with TWO OTHER tasks served in between, on a lane whose workers were running fine.
    // The cap counted every offer of a task for the whole session, so a task that keeps coming
    // back after OTHER tasks were served eventually killed the lane even though the lane was
    // serving work the entire time — the board then painted "cannot start" on a full backlog. Only
    // a BACK-TO-BACK streak is a spin. (Under resume-first a task left `in_progress` is served
    // again immediately — that IS the resume — so the "comes back" scenario parks the task on a
    // question, the one way a task really leaves the servable set, and the other workers' "somebody
    // else" answers it, reopening it.)
    const comesBack = await insertTask(
      db,
      { title: 'served, parked, reopened', summary: 'comes back' },
      NO_EMBED,
    );
    const second = await insertTask(db, { title: 'second real task', summary: 'second' }, NO_EMBED);
    const third = await insertTask(db, { title: 'third real task', summary: 'third' }, NO_EMBED);
    const seen: string[] = [];
    const states: string[] = [];
    const sup = createTaskSupervisor({
      connect: () => Promise.resolve(db),
      spawn: async task => {
        const id = String(task.id);
        seen.push(id);
        if (id === String(comesBack.id)) {
          // A worker parks it on a decision it cannot settle: out of selection until answered.
          await updateTaskFields(
            db,
            task.id as never,
            { questions: [{ id, ask: 'which way?', verify: 'the user says' }] },
            NO_EMBED,
          );
        } else {
          await updateTaskFields(db, task.id as never, { state: 'done' }, NO_EMBED);
          // ...and "somebody else" settles the parked one, which is why it is offered again.
          await answerTask(db, comesBack.id as never, 'option A', String(comesBack.id));
        }
        return TaskSpawn.worked;
      },
      onState: state => states.push(state),
    });
    sup.start();

    // Every one of the five offers is served; each attempt moved the row, so no wait is earned.
    await until(() => seen.length === 5);
    expect(seen).toEqual([
      String(comesBack.id),
      String(second.id),
      String(comesBack.id),
      String(third.id),
      String(comesBack.id),
    ]);
    await until(() => sup.state() === TaskState.idle);
    expect(states).not.toContain(TaskState.held);

    await sup.stop();
  });

  it('does NOT give up on a task served back-to-back while every attempt MOVES it', async () => {
    // A long task is worked in sessions: each worker finishes its session by releasing the row,
    // which under resume-first means the SAME task is served again immediately — a back-to-back
    // streak made of real work. Counting those attempts painted "cannot start" with the task
    // still open. A spin is attempts that leave the row in the state they claimed it in.
    const long = await insertTask(
      db,
      {
        title: 'a task that takes several sessions',
        summary: 'progresses every time',
      },
      NO_EMBED,
    );
    const seen: string[] = [];
    const states: string[] = [];
    const sup = createTaskSupervisor({
      connect: () => Promise.resolve(db),
      spawn: async task => {
        seen.push(String(task.id));
        // What a real worker leaves behind on a session that advanced but did not finish: a note
        // of what it found, and the row handed back so the next session can claim it.
        await appendWorkLog(db, task.id as never, `session ${seen.length} — found one more thing`);
        const done = seen.length >= 5;
        await updateTaskFields(db, task.id as never, { state: done ? 'done' : 'open' }, NO_EMBED);
        return spawnOfShape(done ? WorkerShapes.finished : WorkerShapes.changedSomething);
      },
      onState: state => states.push(state),
    });
    sup.start();

    // Five back-to-back dispatches on ONE row, with no wait between them, because each one moved it.
    await until(() => seen.length === 5);
    expect(seen).toEqual(Array.from({ length: 5 }, () => String(long.id)));
    await until(() => sup.state() === TaskState.idle);
    expect(states).not.toContain(TaskState.held);

    await sup.stop();
  });

  it('keeps serving a task whose workers only ever log what they would do next', async () => {
    // OBSERVED 2026-09-17 on task:tmmhvmhc5ply524j9wp2: 30 consecutive workers resumed, wrote an
    // almost identical "resumed here — next: run the probe" line, returned inside a minute and
    // left the row exactly where it was. The lane used to read that log entry as movement and
    // reset the cap, so it could never fire — 45 minutes of respawning on one task. The session
    // here is that session, transcript and all (`WorkerShapes.resumedAndPlanned`).
    //
    // A logged next step is still not work — `spawnFor` calls this exit `stalled`, and by the time
    // the lane hears that word the host has put it to the judge, which writes the next worker a
    // handoff. What the lane must NOT do is give up on it or sit out a wait: neither decides
    // anything, and a task nobody is deciding about is a task nobody is working.
    const stuck = await insertTask(
      db,
      { title: 'a task whose workers only plan', summary: 'never moves' },
      NO_EMBED,
    );
    const seen: string[] = [];
    const states: string[] = [];
    const sup = createTaskSupervisor({
      connect: () => Promise.resolve(db),
      spawn: async task => {
        seen.push(String(task.id));
        await settle(5);
        return spawnOfShape(WorkerShapes.resumedAndPlanned);
      },
      onState: state => states.push(state),
    });
    sup.start();

    await until(() => seen.length >= 3, 8_000);
    expect(seen.every(id => id === String(stuck.id))).toBe(true);
    expect(states).not.toContain(TaskState.held);

    await sup.stop();
  });

  it('names the task, and what it last logged, in the line it waits behind', async () => {
    // THE measured spin (jyq2cjbh1zkl3j2gfdtz): the task was in_progress with a NEXT STEP pending
    // ("run the client suite"), and each resumed worker returned without running it and without
    // logging a single progress entry. The lane then held with a message that said only "still
    // servable after 3 attempts" — nothing about the worker having done nothing. A resumed worker
    // that returns without moving the row at all must be called a spin in the detail a human reads.
    const stuck = await insertTask(
      db,
      { title: 'resume that spins', summary: 'stuck resume' },
      NO_EMBED,
    );
    await updateTaskFields(
      db,
      stuck.id,
      {
        state: 'in_progress',
        work_log: ['wired the injects', 'flipped the four sites — next: run the client suite'],
      },
      NO_EMBED,
    );
    const details: string[] = [];
    const sup = createTaskSupervisor({
      connect: () => Promise.resolve(db),
      // The worked-but-motionless worker that nobody could rule on: it never reached the tracker
      // at all, and no verdict could be had about why.
      spawn: () => Promise.resolve(TaskSpawn.deferred),
      onState: (_state, detail) => details.push(detail),
    });
    sup.start();

    await until(() => waitLine(details) !== undefined);
    expect(waitLine(details)).toContain('resume that spins');
    expect(waitLine(details)).toContain('last log entry:');
    expect(waitLine(details)).toContain('next: run the client suite');

    await sup.stop();
  });

  it('clamps a decision-sized title and log entry instead of painting the board with prose', async () => {
    // Observed on task:ldc6lx9zrguiyvkbdo3i: a DECISION was filed as a task, so its title held the
    // whole argument — 1.4k characters. The held line pasted it verbatim and the board's task lane
    // became a wall of red prose with the lane's own sentence lost inside it, which reads as a
    // crash rather than as a lane waiting for a human. The id must survive whole: it is what the
    // reader acts on.
    const essay = `A decision for you, not a bug. ${'The two trees disagree about repeats. '.repeat(40)}`;
    const long = await insertTask(db, { title: essay, summary: 'decision' }, NO_EMBED);
    await updateTaskFields(
      db,
      long.id,
      {
        state: 'in_progress',
        work_log: [`[finding] ${'the skip is not silent and is reversible. '.repeat(20)}`],
      },
      NO_EMBED,
    );
    const details: string[] = [];
    const sup = createTaskSupervisor({
      connect: () => Promise.resolve(db),
      spawn: () => Promise.resolve(TaskSpawn.deferred),
      onState: (_state, detail) => details.push(detail),
    });
    sup.start();

    await until(() => waitLine(details) !== undefined);
    const line = waitLine(details)!;
    expect(line).toContain(String(long.id));
    expect(line).toContain('A decision for you, not a bug.');
    expect(line).not.toContain(essay);
    expect(line).toContain('…');
    // Long enough to say what is holding the lane up — and why nothing was decided — short enough
    // to read on a card.
    expect(line.length).toBeLessThan(600);

    await sup.stop();
  });

  it('says a spawn CRASHED rather than blaming an unconfigured lane', async () => {
    // `.catch(() => TaskSpawn.skipped)` used to fold every spawn failure into the "lane
    // unconfigured?" hold, so the board explained a crash with a cause that had not happened.
    await insertTask(db, { title: 'open while the spawn throws', summary: 'crash' }, NO_EMBED);
    const details: string[] = [];
    const sup = createTaskSupervisor({
      connect: () => Promise.resolve(db),
      spawn: () => Promise.reject(new Error('claude CLI is not on PATH')),
      onState: (state, detail) => {
        if (state === TaskState.held) details.push(detail);
      },
    });
    sup.start();

    await until(() => sup.state() === TaskState.held);
    expect(details[0]).toContain('claude CLI is not on PATH');
    expect(details[0]).not.toContain('no profile bound');

    await sup.stop();
  });

  it('holds (rather than spins) when no worker can be started at all', async () => {
    await insertTask(
      db,
      { title: 'open while the lane is unconfigured', summary: 'unconfigured' },
      NO_EMBED,
    );
    let calls = 0;
    const sup = createTaskSupervisor({
      connect: () => Promise.resolve(db),
      spawn: () => {
        calls += 1;
        return Promise.resolve(TaskSpawn.skipped);
      },
    });
    sup.start();

    await until(() => sup.state() === TaskState.held);
    await settle(300);
    expect(calls).toBe(1);
    expect(sup.state()).toBe(TaskState.held);

    await sup.stop();
  });

  it('looks again after `retry`, so fixing the configuration does not need a reload', async () => {
    await insertTask(db, { title: 'held until the lane is fixed', summary: 'held' }, NO_EMBED);
    let workable = false;
    const seen: string[] = [];
    const sup = createTaskSupervisor({
      connect: () => Promise.resolve(db),
      spawn: async task => {
        seen.push(String(task.id));
        if (!workable) return TaskSpawn.skipped;
        await updateTaskFields(db, task.id, { state: 'done' }, NO_EMBED);
        return TaskSpawn.worked;
      },
    });
    sup.start();
    await until(() => sup.state() === TaskState.held);
    expect(seen).toHaveLength(1);

    workable = true;
    sup.retry();
    await until(() => sup.state() === TaskState.idle);
    expect(seen).toHaveLength(2);
    expect(await nextLeaf(db)).toBeNull();

    await sup.stop();
  });

  // NEITHER LANE MAY OWN A TIMER (task e8psvvpneuj8kpyyx6bx). The behavioural cases above all pass
  // with a 5s recheck tick present — that is precisely why they cannot catch its return. The user's
  // ruling is that supervision IS the two selects: "If nothing is there, no wait, nothing runs."
  // A timer re-introduced anywhere in either supervisor is a timed re-check whatever it is called,
  // so this is asserted on the source, the only place the absence of a scheduler is visible.
  it('schedules no work in either lane — the two selects are the whole supervision model', async () => {
    for (const file of ['task-supervisor.ts', 'triage-supervisor.ts']) {
      const src = readFileSync(new URL(file, import.meta.url), 'utf8');
      // Only the prose explaining the removal may name them; code lines may not.
      const code = src
        .split('\n')
        .filter(line => !/^\s*(\*|\/\/|\/\*)/.test(line))
        .join('\n');
      // NOTHING IS SERVED ON A CLOCK — that is the rule, and it is intact. `setInterval` would be
      // a poll by any name and stays banned outright. Every `setTimeout` either lane holds is a
      // RE-LOOK, scheduled for something that publishes no tracker row and therefore has no event
      // to wait on instead: an exclusive check running in another process, a fruitless streak's
      // backoff (the wait that replaced the attempt cap on 2026-09-20), an unbound profile the
      // user may have bound since. None of them can serve work on its own — each re-enters the
      // same drain the selects do, which finds the cause still there and waits again.
      expect(code, `${file} must never poll`).not.toMatch(/setInterval/);
      for (const line of code.split('\n').filter(l => l.includes('setTimeout')))
        expect(line, `${file} may only schedule a re-look`).toMatch(/recheck|wake/);
      // And both writers of the one reactive variable must still be there.
      expect(code, `${file} must keep its LIVE SELECT`).toContain('watchTables(');
    }
  });

  it('starts the queued task at once when resumed, even while its first attach is still connecting', async () => {
    // The resume button runs `start()` and then `retry()`; a slow connect left the second call
    // with no db, and the first attach landed with nobody draining — the lane sat idle on work.
    const queued = await insertTask(
      db,
      { title: 'queued before start', summary: 'queued' },
      NO_EMBED,
    );
    const rec = recorder();
    const sup = createTaskSupervisor({
      connect: () => settle(150).then(() => db),
      spawn: rec.spawn,
    });
    sup.start();
    sup.retry();
    await until(() => rec.seen.length === 1, 2_000);
    expect(rec.seen).toEqual([String(queued.id)]);
    await sup.stop();
  });

  it('starts the queued task at once when restarted while a stopped attach is still connecting', async () => {
    const queued = await insertTask(
      db,
      { title: 'queued across a restart', summary: 'q' },
      NO_EMBED,
    );
    const rec = recorder();
    const sup = createTaskSupervisor({
      connect: () => settle(150).then(() => db),
      spawn: rec.spawn,
    });
    sup.start();
    await sup.stop();
    sup.start();
    await until(() => rec.seen.length === 1, 2_000);
    expect(rec.seen).toEqual([String(queued.id)]);
    await sup.stop();
  });

  it('stops spawning once stopped', async () => {
    const rec = recorder();
    const sup = createTaskSupervisor({
      connect: () => Promise.resolve(db),
      spawn: rec.spawn,
    });
    sup.start();
    await until(() => sup.state() === TaskState.idle);
    await sup.stop();

    await insertTask(db, { title: 'filed after the stop', summary: 'after' }, NO_EMBED);
    await settle(500);
    expect(rec.seen).toEqual([]);
    expect(sup.state()).toBe(TaskState.stopped);
  });

  it('leaves a worker that is already running to finish when the user presses pause', async () => {
    // The pause the board offers is `stop()`. It must stop the NEXT worker and never the running
    // one: killing a worker mid-edit leaves a half-written tree and a task checked out with nobody
    // on it. Asserted with a spawn that only returns when this test lets it.
    const running = await insertTask(
      db,
      { title: 'worker already running on this', summary: 'running' },
      NO_EMBED,
    );
    let release: () => void = () => undefined;
    const gate = new Promise<void>(resolve => {
      release = resolve;
    });
    const seen: string[] = [];
    let finished = false;
    const sup = createTaskSupervisor({
      connect: () => Promise.resolve(db),
      spawn: async task => {
        seen.push(String(task.id));
        await gate;
        await updateTaskFields(db, task.id as never, { state: 'done' }, NO_EMBED);
        finished = true;
        return TaskSpawn.worked;
      },
    });
    sup.start();
    await until(() => seen.length === 1);
    expect(seen).toEqual([String(running.id)]);

    // The pause itself, while that worker is mid-run.
    await sup.stop();
    expect(sup.state()).toBe(TaskState.stopped);
    expect(finished).toBe(false);

    // Work filed during the pause is NOT picked up...
    await insertTask(db, { title: 'filed while paused', summary: 'later' }, NO_EMBED);
    await settle(300);
    expect(seen).toEqual([String(running.id)]);

    // ...but the worker that was already running still gets to complete its task.
    release();
    await until(() => finished);
    expect(finished).toBe(true);
    expect(seen).toEqual([String(running.id)]);
  });

  it('RESUMES an interrupted in-progress task before serving any open leaf', async () => {
    // A worker that was killed, timed out or dropped mid-run leaves its task `in_progress` with the
    // handoff work_log still on it. That task must be served FIRST, ahead of every open leaf — the
    // router's own ordering (`runRouter` serves the active task before the next) — because the
    // interrupt already lost the worker's in-session memory; losing the task's accumulated progress
    // too would be compounding the loss.
    const interrupted = await insertTask(
      db,
      { title: 'left half-finished', summary: 'interrupted' },
      NO_EMBED,
    );
    const open = await insertTask(db, { title: 'a fresh open task', summary: 'open' }, NO_EMBED);
    // `interrupted` is now the ONLY in_progress row and `open` the only OPEN leaf — so the two
    // halves of selection point at different tasks, and only the RESUME half picks `interrupted`.
    await updateTaskFields(
      db,
      interrupted.id,
      {
        state: 'in_progress',
        work_log: ['wired the resume surfaces', 'patched the brief'],
      },
      NO_EMBED,
    );
    const seen: string[] = [];
    const sup = createTaskSupervisor({
      connect: () => Promise.resolve(db),
      spawn: async task => {
        seen.push(String(task.id));
        await updateTaskFields(db, task.id as never, { state: 'done' }, NO_EMBED);
        return TaskSpawn.worked;
      },
    });
    sup.start();

    await until(() => seen.length === 2);
    expect(seen[0]).toBe(String(interrupted.id));
    expect(seen[1]).toBe(String(open.id));

    await sup.stop();
  });

  it('says WHY nothing is servable, rather than "watching for work" over a full tracker', async () => {
    // Reported 2026-09-21: "Task lane watching for work — how, when there are 4 open tasks?" Both
    // facts were true at once, and the board printed only the useless one. The lane now counts the
    // reasons `nextLeaf` refused them, which is the difference between "nothing to do" and "answer
    // the question on one of these".
    const blocker = await insertTask(
      db,
      {
        title: 'in_progress and parked on its own question',
        summary: 'blocker',
        state: 'in_progress',
        questions: [{ id: 'qwhy1', ask: 'blocked on what?', verify: 'the user decides' }],
      },
      NO_EMBED,
    );
    await insertTask(
      db,
      { title: 'blocked on the parked one', summary: 'blocked', blocked_by: [blocker.id] },
      NO_EMBED,
    );
    await insertTask(
      db,
      {
        title: 'parked on an unanswered question',
        summary: 'parked',
        questions: [{ id: 'qwhy2', ask: 'which way?', verify: 'the user says' }],
      },
      NO_EMBED,
    );

    const details: string[] = [];
    const sup = createTaskSupervisor({
      connect: () => Promise.resolve(db),
      spawn: () => Promise.resolve(TaskSpawn.worked),
      onState: (_state, detail) => details.push(detail),
    });
    sup.start();

    await until(() => details.some(d => d.includes('none servable')));
    const said = details.find(d => d.includes('none servable'))!;
    expect(said).toContain('3 unfinished tasks');
    expect(said).toContain('2 parked on an unanswered question');
    expect(said).toContain('1 blocked by unfinished work');

    await sup.stop();
  });

  it('never offers a task the tracker itself would not serve (blocked or question-parked)', async () => {
    // One of each unservable shape, plus nothing else in the store. (An in_progress task is NOT
    // unservable any more — that is the resume half, asserted in the case above.)
    const blocker = await insertTask(
      db,
      {
        title: 'in_progress AND parked, so not a resume target either',
        summary: 'blocker',
        state: 'in_progress',
        questions: [{ id: 'qblk2', ask: 'blocked on what?', verify: 'the user decides' }],
      },
      NO_EMBED,
    );
    await insertTask(
      db,
      {
        title: 'blocked on the parked one',
        summary: 'blocked',
        blocked_by: [blocker.id],
      },
      NO_EMBED,
    );
    await insertTask(
      db,
      {
        title: 'parked on an unanswered question',
        summary: 'parked',
        questions: [{ id: 'qparked', ask: 'which way?', verify: 'the user says' }],
      },
      NO_EMBED,
    );
    // The tracker's own answer — the definition this supervisor defers to.
    expect(await nextLeaf(db)).toBeNull();

    const rec = recorder();
    const sup = createTaskSupervisor({
      connect: () => Promise.resolve(db),
      spawn: rec.spawn,
    });
    sup.start();
    await until(() => sup.state() === TaskState.idle);
    await settle(300);
    expect(rec.seen).toEqual([]);

    await sup.stop();
  });
});

/**
 * A worker only runs while its task is `in_progress`. These pin the rule from the outside: the
 * supervisor is handed a spawn that does what a real worker does to the TRACKER (moves its task out
 * of `in_progress`) and then keeps running, exactly as the measured 2026-09-17 case did — the
 * process alive 24 minutes after its last write, holding the lane's one slot with a full backlog.
 * What is asserted is that the lane asks it to stop, on the task's state change alone, with no tick
 * and without waiting for the process to exit.
 */
describe('task supervisor — the worker dies when its task leaves in_progress', () => {
  /** A spawn that finishes its task in the tracker and then LINGERS, like the real worker did. */
  function lingerer(endState: 'feedback' | 'validating') {
    let release = (): void => undefined;
    const exited = new Promise<void>(resolve => {
      release = resolve;
    });
    const spawn = async (task: { id: unknown }): Promise<TaskSpawn> => {
      await updateTaskFields(db, task.id as never, { state: endState }, NO_EMBED);
      await exited; // the process is still alive — nothing has exited yet
      return TaskSpawn.worked;
    };
    return {
      spawn,
      release: () => {
        release();
      },
    };
  }

  it('signals the worker when its task completes into validating, without waiting for the exit', async () => {
    const task = await insertTask(
      db,
      { title: 'finished but still running', summary: 'f' },
      NO_EMBED,
    );
    const worker = lingerer('validating');
    const stops: { id: string; state: string }[] = [];

    const sup = createTaskSupervisor({
      connect: () => Promise.resolve(db),
      spawn: worker.spawn,
      stopWorker: (t, state) => stops.push({ id: String(t.id), state }),
    });
    sup.start();

    await until(() => stops.length > 0);
    expect(stops).toEqual([{ id: String(task.id), state: 'validating' }]);
    // The point of the fix: the lane did not have to wait for the process.
    worker.release();
    await sup.stop();
  });

  it('stops the worker without painting a word about it', async () => {
    // USER RULING, 2026-09-21: "if the lane has finished the task, the process must be killed
    // instantly and silently, with no logs — that is the natural behaviour for every task". The
    // lane used to repaint itself `finishing up on <id>` here — a line the board got once per task,
    // for the ordinary end of a worker. The task's own state change is the event; this is just the
    // lane letting go.
    await insertTask(db, { title: 'finished and gone from the tab', summary: 'g' }, NO_EMBED);
    const worker = lingerer('validating');
    const lines: string[] = [];
    const stops: string[] = [];

    const sup = createTaskSupervisor({
      connect: () => Promise.resolve(db),
      spawn: worker.spawn,
      stopWorker: t => stops.push(String(t.id)),
      onState: (_state, detail) => lines.push(detail),
    });
    sup.start();

    await until(() => stops.length === 1);
    // The lane is still `working` and still says so: a process IS still running, and it is holding
    // it until it exits.
    expect(sup.state()).toBe(TaskState.working);
    expect(lines.at(-1)).toMatch(/^task worker on /);
    expect(lines.some(l => l.includes('finishing up'))).toBe(false);

    worker.release();
    await sup.stop();
  });

  it('signals once, not once per live event', async () => {
    await insertTask(db, { title: 'parked its question and kept going', summary: 'p' }, NO_EMBED);
    const worker = lingerer('feedback');
    const stops: string[] = [];

    const sup = createTaskSupervisor({
      connect: () => Promise.resolve(db),
      spawn: worker.spawn,
      stopWorker: t => stops.push(String(t.id)),
    });
    sup.start();
    await until(() => stops.length > 0);

    // More `task` events while the same worker is still alive — a burst is the normal case.
    await insertTask(db, { title: 'noise one', summary: 'n1' }, NO_EMBED);
    await insertTask(db, { title: 'noise two', summary: 'n2' }, NO_EMBED);
    await settle(400);
    expect(stops).toHaveLength(1);

    worker.release();
    await sup.stop();
  });

  it('signals the worker when the user marks its task done mid-run', async () => {
    // User message eilx7yzoamo39sj8d801: "I must be able to mark task done even if it's being
    // worked on". The worker never moves its own row; the board's Finish does, from outside.
    const task = await insertTask(
      db,
      { title: 'finished under a live worker', summary: 'u' },
      NO_EMBED,
    );
    let release = (): void => undefined;
    const exited = new Promise<void>(resolve => {
      release = resolve;
    });
    let running = false;
    const stops: { id: string; state: string }[] = [];

    const sup = createTaskSupervisor({
      connect: () => Promise.resolve(db),
      spawn: async () => {
        running = true;
        await exited;
        return TaskSpawn.worked;
      },
      stopWorker: (t, state) => stops.push({ id: String(t.id), state }),
    });
    sup.start();
    await until(() => running);
    expect((await getTask(db, task.id))?.state).toBe('in_progress');

    await updateTaskFields(db, task.id, { state: 'done' }, NO_EMBED);
    await until(() => stops.length > 0);
    expect(stops).toEqual([{ id: String(task.id), state: 'done' }]);
    expect((await getTask(db, task.id))?.state).toBe('done');

    release();
    await sup.stop();
  });

  it('leaves a worker alone while its task is still in_progress', async () => {
    await insertTask(db, { title: 'genuinely working', summary: 'w' }, NO_EMBED);
    let release = (): void => undefined;
    const exited = new Promise<void>(resolve => {
      release = resolve;
    });
    const stops: string[] = [];

    const sup = createTaskSupervisor({
      connect: () => Promise.resolve(db),
      // Logs progress and stays in_progress — a worker in the middle of its unit of work.
      spawn: async task => {
        await updateTaskFields(db, task.id as never, { work_log: ['still going'] }, NO_EMBED);
        await exited;
        await updateTaskFields(db, task.id as never, { state: 'done' }, NO_EMBED);
        return TaskSpawn.worked;
      },
      stopWorker: t => stops.push(String(t.id)),
    });
    sup.start();

    await settle(600);
    expect(stops).toEqual([]);
    release();
    await sup.stop();
  });
});

/**
 * USER REPORT, 2026-09-15: "i clicked continue work on harness, but no worker started" — and the
 * board said nothing at all. The press itself reaches `start()`, but every lane hands its drain to
 * the floor: `void drain()` in the live-event callback and in `attachAndSelect`. A rejection there
 * was observed by NOBODY — the lane stayed painted `idle — task supervisor started`, no line
 * reached the output channel or the activity feed, and the user got a button that looked like it
 * had worked beside a tracker that never spawned anything.
 *
 * A press that cannot start a lane has to SAY so. This case breaks the tracker read the drain
 * depends on and asserts the lane reports it instead of falling silent.
 */
describe('a lane that fails mid-drain says so instead of going quiet', () => {
  it('reports the failure that stopped it, and names the reason', async () => {
    const states: { state: TaskState; detail: string }[] = [];
    const rejections: unknown[] = [];
    const onRejection = (err: unknown): void => void rejections.push(err);
    process.on('unhandledRejection', onRejection);

    // Reads succeed while the lane attaches, then fail — the shape of a tracker connection that
    // drops (or a store that errors) between the subscription and the next drain.
    let breakReads = false;
    const flaky = new Proxy(db, {
      get(target, prop: string | symbol) {
        const value = Reflect.get(target, prop, target) as unknown;
        if (prop === 'query' && breakReads)
          return () => Promise.reject(new Error('tracker read failed: connection closed'));
        return typeof value === 'function' ? (value as () => unknown).bind(target) : value;
      },
    });

    const sup = createTaskSupervisor({
      connect: () => Promise.resolve(flaky),
      // Never reached: the error lands while the lane looks for the servable task.
      spawn: async () => TaskSpawn.skipped,
      onState: (state, detail) => void states.push({ state, detail }),
    });
    // Attach on an empty pool: the lane subscribes and settles on "nothing to do".
    sup.start();
    await until(() => states.some(s => s.state === TaskState.idle));

    // Now the tracker stops answering, and the lane is asked to look again — which is exactly
    // what pressing "Continue work" does (`applyPaused` calls `start()` then `retry()`).
    states.length = 0;
    breakReads = true;
    sup.retry();
    await until(() => states.some(s => s.state === TaskState.held));

    const held = states.find(s => s.state === TaskState.held);
    expect(
      held,
      `the lane went quiet instead of reporting; states: ${JSON.stringify(states)}`,
    ).toBeDefined();
    expect(held?.detail).toContain('tracker read failed');
    process.off('unhandledRejection', onRejection);
    expect(rejections).toEqual([]);
    await sup.stop();
  });
});

/**
 * USER REPORT, 2026-10-06 (task ldus1mcnfsyr6cu0ac93): "<project> has open tasks but isn't
 * willing to work on them". The validator's `reject` writes the gaps and the log line first and
 * sets the task `open` LAST. The early writes start a drain while the task is still `validating`;
 * the `open` event landed while that drain was still counting why nothing is servable, was
 * absorbed by the in-flight promise, and nothing ever woke the lane again — idle beside a task the
 * router would serve.
 */
describe('an event that lands mid-drain is not lost', () => {
  it('serves a task that became servable while the lane was concluding nothing was', async () => {
    const task = await insertTask(
      db,
      { title: 'sent back by the validator', summary: 'rejected', state: 'validating' },
      NO_EMBED,
    );
    // The count after an empty pick (`whyNothingServable`) is the only reader of this exact query.
    // Held once, it is the window the `open` write falls into.
    let armed = false;
    const gated = new Proxy(db, {
      get(target, prop: string | symbol) {
        const value = Reflect.get(target, prop, target) as unknown;
        if (prop === 'query')
          return async (sql: string, ...rest: unknown[]) => {
            if (armed && sql === LIVE_TASKS_QUERY) {
              armed = false;
              await updateTaskFields(db, task.id, { state: 'open' }, NO_EMBED);
              await settle();
            }
            return (value as (...a: unknown[]) => unknown).call(target, sql, ...rest);
          };
        return typeof value === 'function' ? (value as () => unknown).bind(target) : value;
      },
    });
    const rec = recorder();
    const sup = createTaskSupervisor({ connect: () => Promise.resolve(gated), spawn: rec.spawn });
    sup.start();
    await until(() => sup.state() === TaskState.idle);
    expect(rec.seen).toEqual([]);

    // The reject's first write: the task is still `validating` when the drain it starts picks.
    armed = true;
    await appendWorkLog(db, task.id, '[validation] sent back');

    await until(() => rec.seen.length === 1);
    expect(rec.seen).toEqual([String(task.id)]);
    expect(rec.maxInFlight).toBe(1);
    await sup.stop();
  });
});

/**
 * THE DOUBLE DISPATCH (task joe15rx2fm9kpbua2fu5, the user's own report: several workers were
 * dispatched onto one in-progress task within moments of each other, each ran its own copy of the
 * same surrealkv repro, and five-plus orphaned zsh/surreal processes on different ports were left
 * mid-test with nobody to reap them).
 *
 * The resume-first half above is what a second lane trips over: an `in_progress` row is served
 * FIRST, and nothing in it says whether the run behind it is an interrupted one or one that started
 * a moment ago somewhere this process cannot see. The "one worker at a time" invariant is a single
 * in-process promise, so it is exactly as wide as one extension host — a reload, a second window or
 * a hook-driven lane is outside it.
 *
 * What these pin is the pair, not just the refusal: a foreign claim seconds old is refused WITH a
 * held line naming it, an old one is still resumed (the interrupted-worker case must not become
 * unreachable), and this lane's OWN claim is never refused back-to-back, because `started_at` is
 * stamped once at the claim and a task worked across sessions stays young for its first minutes.
 */
describe('task supervisor — a fresh claim by another lane is not dispatched onto', () => {
  /** An `in_progress` row stamped as though a worker claimed it `agoMs` ago somewhere else. */
  async function foreignClaim(title: string, agoMs: number) {
    const task = await insertTask(db, { title, summary: title }, NO_EMBED);
    await updateTaskFields(
      db,
      task.id,
      {
        state: 'in_progress',
        started_at: new Date(Date.now() - agoMs),
      } as never,
      NO_EMBED,
    );
    return task;
  }

  it('refuses a seconds-old claim this lane did not make, and says so', async () => {
    const taken = await foreignClaim('another lane just took this', 4_000);
    const seen: string[] = [];
    const states: { detail: string; state: TaskState }[] = [];
    const sup = createTaskSupervisor({
      connect: () => Promise.resolve(db),
      spawn: async task => {
        seen.push(String(task.id));
        // Only ever reached by a build that LOST the rule. It finishes the task so that build
        // fails on the assertion below instead of spinning on a row nothing ever moves.
        await updateTaskFields(db, task.id as never, { state: 'done' }, NO_EMBED);
        return TaskSpawn.worked;
      },
      onState: (state, detail) => void states.push({ detail, state }),
    });
    sup.start();
    await until(() => states.some(s => s.state === TaskState.held));

    expect(seen, 'a second worker was dispatched onto a live claim').toEqual([]);
    const held = states.find(s => s.state === TaskState.held);
    expect(held?.detail).toContain(String(taken.id));
    expect(held?.detail).toContain('this lane did not start it');
    await sup.stop();
  });

  it('still resumes a claim old enough to be an interrupted run', async () => {
    // The same row, one stamp apart — dead-implementation sensitive against the case above.
    const interrupted = await foreignClaim('left half-finished', 10 * 60_000);
    const seen: string[] = [];
    const sup = createTaskSupervisor({
      connect: () => Promise.resolve(db),
      spawn: async task => {
        seen.push(String(task.id));
        await updateTaskFields(db, task.id as never, { state: 'done' }, NO_EMBED);
        return TaskSpawn.worked;
      },
    });
    sup.start();
    await until(() => seen.length === 1);

    expect(seen).toEqual([String(interrupted.id)]);
    await sup.stop();
  });

  it('serves a seconds-old claim the host marked as its own with `claimed`', async () => {
    // The board's Take over: the host sets the task in_progress from this window. Same row shape
    // as the refused case above; `claimed` is the only difference.
    const taken = await foreignClaim('taken over from the board', 4_000);
    const seen: string[] = [];
    const sup = createTaskSupervisor({
      connect: () => Promise.resolve(db),
      spawn: async task => {
        seen.push(String(task.id));
        await updateTaskFields(db, task.id as never, { state: 'done' }, NO_EMBED);
        return TaskSpawn.worked;
      },
    });
    sup.claimed(String(taken.id));
    sup.start();
    await until(() => seen.length === 1);

    expect(seen).toEqual([String(taken.id)]);
    await sup.stop();
  });

  it('serves the play press, which names the task by the board’s short id', async () => {
    // Board rows carry `shortId(t.id)` and the play button sends that id straight to `claimed`
    // (task rrbusjv1k9ivy428g1st): the lane held the user's own press as another lane's claim.
    const taken = await foreignClaim('played from the board', 4_000);
    const seen: string[] = [];
    const sup = createTaskSupervisor({
      connect: () => Promise.resolve(db),
      spawn: async task => {
        seen.push(String(task.id));
        await updateTaskFields(db, task.id as never, { state: 'done' }, NO_EMBED);
        return TaskSpawn.worked;
      },
    });
    sup.claimed(String(taken.id).replace(/^task:⟨?|⟩$/g, ''));
    sup.start();
    await until(() => seen.length === 1);

    expect(seen).toEqual([String(taken.id)]);
    await sup.stop();
  });

  it('never refuses its OWN claim, so back-to-back sessions on one task still work', async () => {
    // The lane claims an open task itself (`claimForDispatch` stamps `started_at` at that moment),
    // and the first worker returns with the task still in progress. The row is now seconds old AND
    // in_progress — the exact shape the rule above refuses — but it is ours, so resume-first must
    // hand it straight to a second worker.
    await insertTask(db, { title: 'worked in sessions', summary: 'long' }, NO_EMBED);
    const seen: string[] = [];
    const sup = createTaskSupervisor({
      connect: () => Promise.resolve(db),
      spawn: async task => {
        seen.push(String(task.id));
        if (seen.length >= 2) {
          await updateTaskFields(db, task.id as never, { state: 'done' }, NO_EMBED);
        }
        return TaskSpawn.worked;
      },
    });
    sup.start();
    await until(() => seen.length === 2);

    expect(seen.length, 'the lane refused the claim it had just made itself').toBe(2);
    expect(seen[0]).toBe(seen[1]);
    await sup.stop();
  });
});

/**
 * TWO EDITOR WINDOWS ON ONE FOLDER — the hole the timestamp rule above cannot close.
 *
 * Window B's activation correctly leaves window A's workers running: their host process is alive,
 * so they are not orphans (`reapForeignWorkers`). B's task lane then reads the tracker, sees A's
 * task sitting `in_progress`, and resumes it — two live workers editing one checkout, interleaving
 * edits and both able to reach `complete` on the same task. `foreignFreshClaim` does not catch it
 * because it expires after `FOREIGN_CLAIM_GRACE_MS`, and it has to expire: an interrupted worker's
 * task must become resumable again, and a tracker row alone cannot tell the two apart.
 *
 * The worker registry can. Every spawn writes its pid, role and `task:<id>` to a machine-wide file,
 * and `aliveClaims` reports the ones whose process is still there. What these cases pin is that the
 * dispatch path asks it — that a claimed task is PASSED OVER rather than served (and the lane goes
 * on to the next open task instead of idling), that the lane says which process holds it when there
 * is nothing else to serve, and that the rule is narrow enough not to fire on the validate lane's
 * worker, which legitimately holds the same task id.
 */
describe('task supervisor — a task a live worker already holds is not dispatched onto', () => {
  /** A registry entry as another editor window's live task worker would have written it. */
  function claimOf(taskId: string, over: Partial<WorkerClaim> = {}): WorkerClaim {
    return {
      instance: 'another-window',
      host: 4321,
      pid: 2580,
      role: 'task',
      subject: taskId,
      command: 'claude',
      startedAt: new Date(Date.now() - 10 * 60_000).toISOString(),
      ...over,
    };
  }

  /** An `in_progress` row old enough that only the registry rule can refuse it. */
  async function heldByAnotherWindow(title: string) {
    const task = await insertTask(db, { title, summary: title }, NO_EMBED);
    await updateTaskFields(
      db,
      task.id,
      { state: 'in_progress', started_at: new Date(Date.now() - 10 * 60_000) } as never,
      NO_EMBED,
    );
    return task;
  }

  it('passes over the held task and serves a different one instead', async () => {
    const held = await heldByAnotherWindow('window A is working this');
    const free = await insertTask(db, { title: 'nobody is on this', summary: 'free' }, NO_EMBED);
    const rec = recorder();

    const sup = createTaskSupervisor({
      connect: () => Promise.resolve(db),
      spawn: rec.spawn,
      liveWorkers: () => [claimOf(String(held.id))],
    });
    sup.start();

    await until(() => rec.seen.length === 1);
    await settle(200);
    // The open backlog is still this window's to serve — holding the whole lane because another
    // window is busy would trade a collision for an idle window.
    expect(rec.seen, 'a second worker was dispatched onto a task a live worker holds').toEqual([
      String(free.id),
    ]);
    // Still in progress, untouched: the other window's worker owns it and finishes it.
    expect((await getTask(db, held.id))?.state).toBe('in_progress');
    await sup.stop();
  });

  it('holds, naming the process, when the held task is the only servable one', async () => {
    const held = await heldByAnotherWindow('the only task there is');
    const seen: string[] = [];
    const states: { detail: string; state: TaskState }[] = [];

    const sup = createTaskSupervisor({
      connect: () => Promise.resolve(db),
      spawn: async task => {
        seen.push(String(task.id));
        // Only reached by a build that lost the rule — finish the row so that build fails on the
        // assertion rather than spinning on a task nothing moves.
        await updateTaskFields(db, task.id as never, { state: 'done' }, NO_EMBED);
        return TaskSpawn.worked;
      },
      liveWorkers: () => [claimOf(String(held.id), { pid: 9182 })],
      onState: (state, detail) => void states.push({ detail, state }),
    });
    sup.start();
    await until(() => states.some(s => s.state === TaskState.held));

    expect(seen, 'a second worker was dispatched onto a task a live worker holds').toEqual([]);
    const line = states.find(s => s.state === TaskState.held)?.detail ?? '';
    expect(line).toContain(String(held.id));
    expect(line).toContain('9182');
    await sup.stop();
  });

  it('ignores a claim from another LANE on the same task, so a validate pass blocks nothing', async () => {
    // Dead-implementation guard against a rule written as "any live worker on this id". The validate
    // lane legitimately holds the same task id on its own worker; refusing here would make a task
    // that has just been validated unresumable.
    const task = await heldByAnotherWindow('validated, handed back, worked again');
    const rec = recorder();

    const sup = createTaskSupervisor({
      connect: () => Promise.resolve(db),
      spawn: rec.spawn,
      liveWorkers: () => [claimOf(String(task.id), { role: 'validate' })],
    });
    sup.start();

    await until(() => rec.seen.length === 1);
    expect(rec.seen).toEqual([String(task.id)]);
    await sup.stop();
  });
});

describe('task supervisor — a task whose stopped worker is still winding down', () => {
  it('holds the lane on it, naming the process, and dispatches nobody until the pid is gone', async () => {
    // SIGTERM is a request: a worker keeps running while it winds down, still writing work-log
    // lines and possibly still editing the checkout. Its registry entry used to leave the file the
    // moment the signal landed, and the task was served again under it.
    const dir = mkdtempSync(join(tmpdir(), 'ph-winding-down-'));
    const file = join(dir, 'workers.json');
    try {
      const task = await insertTask(db, { title: 'stopped mid-run', summary: 'stopped' }, NO_EMBED);
      await updateTaskFields(
        db,
        task.id,
        { state: 'in_progress', started_at: new Date(Date.now() - 10 * 60_000) } as never,
        NO_EMBED,
      );
      const probe = {
        file,
        alive: () => true,
        commandOf: () => 'claude -p',
        terminate: () => true,
      };
      await claimWorker(
        { pid: 7373, role: 'task', command: 'claude', subject: String(task.id) },
        file,
      );
      expect(await stopWorkersFor(String(task.id), 'task', probe)).toMatchObject([{ pid: 7373 }]);

      const seen: string[] = [];
      const states: { detail: string; state: TaskState }[] = [];
      const sup = createTaskSupervisor({
        connect: () => Promise.resolve(db),
        spawn: async next => {
          seen.push(String(next.id));
          await updateTaskFields(db, next.id as never, { state: 'done' }, NO_EMBED);
          return TaskSpawn.worked;
        },
        liveWorkers: () => aliveClaims(probe),
        onState: (state, detail) => void states.push({ detail, state }),
      });
      sup.start();
      await until(() => states.some(s => s.state === TaskState.held));

      expect(
        seen,
        'a second worker was dispatched onto a task its stopped worker still runs on',
      ).toEqual([]);
      const line = states.find(s => s.state === TaskState.held)?.detail ?? '';
      expect(line).toContain(String(task.id));
      expect(line).toContain('already has a live task worker on it (pid 7373');
      await sup.stop();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('a task the host holds out is never served', () => {
  it('passes over a held-out in-progress task and serves the open backlog', async () => {
    // A supervisor `stop` the tracker would not park leaves the row `in_progress`, and resume-first
    // would serve it straight back into the same ruling (task:aaajausn95c0kcauaa2e, 2026-09-26).
    const stopped = await insertTask(
      db,
      { title: 'stopped by the judge', summary: 'stopped', state: 'in_progress' },
      NO_EMBED,
    );
    const open = await insertTask(db, { title: 'open work', summary: 'open' }, NO_EMBED);
    const rec = recorder();
    const sup = createTaskSupervisor({
      connect: () => Promise.resolve(db),
      spawn: rec.spawn,
      heldOut: id => id === String(stopped.id),
    });
    sup.start();
    await until(() => rec.seen.length === 1);
    await until(() => sup.state() === TaskState.idle);
    expect(rec.seen).toEqual([String(open.id)]);
    await sup.stop();
  });
});

describe('a blocked in-progress task is never resumed', () => {
  it('passes over an in-progress task with an open dependency and serves the open backlog', async () => {
    // 5y177wy0vk6un9dl8dh1, 2026-10-01: in progress on 7 open dependencies, resumed 59 times.
    const blocker = await insertTask(db, { title: 'still to do', summary: 'dep' }, NO_EMBED);
    const blocked = await insertTask(
      db,
      { title: 'waits on it', summary: 'waits', state: 'in_progress', blocked_by: [blocker.id] },
      NO_EMBED,
    );
    const rec = recorder();
    const sup = createTaskSupervisor({ connect: () => Promise.resolve(db), spawn: rec.spawn });
    sup.start();
    await until(() => rec.seen.length >= 1);
    expect(rec.seen[0]).toBe(String(blocker.id));
    // Its dependency done, the waiting task is resumed after all.
    await until(() => rec.seen.length === 2);
    expect(rec.seen).toEqual([String(blocker.id), String(blocked.id)]);
    await sup.stop();
  });

  it('is not resumed by the tracker router either', async () => {
    const blocker = await insertTask(db, { title: 'still to do', summary: 'dep' }, NO_EMBED);
    await insertTask(
      db,
      { title: 'waits on it', summary: 'waits', state: 'in_progress', blocked_by: [blocker.id] },
      NO_EMBED,
    );
    expect(await resumableTask(db)).toBeNull();
    await updateTaskFields(db, blocker.id, { state: 'done' }, NO_EMBED);
    expect((await resumableTask(db))?.title).toBe('waits on it');
  });
});

describe('an in-progress task with a pending child is never resumed', () => {
  // rwfykwav9pat3r0cbp6l, 2026-10-16: released in progress with only `complete` left while its
  // child was open; the worker could only find completion refused and exit, an empty run.
  it('serves the open child first, then resumes the parent once the child lands', async () => {
    const parent = await insertTask(
      db,
      { title: 'only complete left', summary: 'parent', state: 'in_progress' },
      NO_EMBED,
    );
    const child = await insertTask(
      db,
      { title: 'still to do', summary: 'child', parent: parent.id },
      NO_EMBED,
    );
    const rec = recorder();
    const sup = createTaskSupervisor({ connect: () => Promise.resolve(db), spawn: rec.spawn });
    sup.start();
    await until(() => rec.seen.length >= 1);
    expect(rec.seen[0]).toBe(String(child.id));
    await until(() => rec.seen.length === 2);
    expect(rec.seen).toEqual([String(child.id), String(parent.id)]);
    await sup.stop();
  });

  it('is not resumed by the tracker router either, while the child is open or validating', async () => {
    const parent = await insertTask(
      db,
      { title: 'only complete left', summary: 'parent', state: 'in_progress' },
      NO_EMBED,
    );
    const child = await insertTask(
      db,
      { title: 'still to do', summary: 'child', parent: parent.id },
      NO_EMBED,
    );
    expect(await resumableTask(db)).toBeNull();
    await updateTaskFields(db, child.id, { state: 'validating' }, NO_EMBED);
    expect(await resumableTask(db)).toBeNull();
    await updateTaskFields(db, child.id, { state: 'done' }, NO_EMBED);
    expect((await resumableTask(db))?.title).toBe('only complete left');
  });
});

describe('one task is dispatched at most a set number of times per hour', () => {
  it('stops re-dispatching a task that keeps coming back, and serves the rest', async () => {
    const stuck = await insertTask(
      db,
      { title: 'keeps coming back', summary: 'stuck', state: 'in_progress' },
      NO_EMBED,
    );
    const other = await insertTask(db, { title: 'other work', summary: 'other' }, NO_EMBED);
    const seen: string[] = [];
    const states: { detail: string; state: TaskState }[] = [];
    const sup = createTaskSupervisor({
      connect: () => Promise.resolve(db),
      // The stuck task's worker hands it back untouched; the other one finishes.
      spawn: async next => {
        seen.push(String(next.id));
        if (String(next.id) === String(other.id))
          await updateTaskFields(db, next.id, { state: 'done' }, NO_EMBED);
        return TaskSpawn.worked;
      },
      dispatchCap: { max: 3, windowMs: 3_600_000 },
      onState: (state, detail) => void states.push({ detail, state }),
    });
    sup.start();
    await until(() => states.some(s => s.state === TaskState.supervised));
    await settle();
    expect(seen.filter(id => id === String(stuck.id))).toHaveLength(3);
    expect(seen).toContain(String(other.id));
    const line = states.find(s => s.state === TaskState.supervised)?.detail ?? '';
    expect(line).toContain(`${String(stuck.id)} was dispatched 3 times`);
    // A write that would wake the lane does not bring the capped task back.
    await updateTaskFields(db, stuck.id, { summary: 'touched' }, NO_EMBED);
    await settle();
    expect(seen.filter(id => id === String(stuck.id))).toHaveLength(3);
    await sup.stop();
  });

  it('serves the open task behind an open capped one', async () => {
    // msg:1zrw68x3krxof1bhk3ht, 2026-10-02: "says task done, yet supervision, and no next task
    // gets picked" — the capped task was handed back open, first in walk order, 103 waiting.
    const stuck = await insertTask(db, { title: 'keeps coming back', summary: 'stuck' }, NO_EMBED);
    const other = await insertTask(db, { title: 'other work', summary: 'other' }, NO_EMBED);
    const seen: string[] = [];
    const sup = createTaskSupervisor({
      connect: () => Promise.resolve(db),
      spawn: async next => {
        seen.push(String(next.id));
        if (String(next.id) === String(other.id))
          await updateTaskFields(db, next.id, { state: 'done' }, NO_EMBED);
        else await updateTaskFields(db, next.id, { state: 'open' }, NO_EMBED);
        return TaskSpawn.worked;
      },
      dispatchCap: { max: 2, windowMs: 3_600_000 },
    });
    sup.start();
    await until(() => seen.includes(String(other.id)));
    expect(seen).toEqual([String(stuck.id), String(stuck.id), String(other.id)]);
    await sup.stop();
  });

  it('names why the other waiting tasks are not servable beside the capped one', async () => {
    const stuck = await insertTask(db, { title: 'keeps coming back', summary: 'stuck' }, NO_EMBED);
    const blocker = await insertTask(
      db,
      { title: 'parked blocker', summary: 'blocker', state: 'in_progress' },
      NO_EMBED,
    );
    await insertTask(
      db,
      { title: 'waits on it', summary: 'waits', blocked_by: [blocker.id] },
      NO_EMBED,
    );
    const states: { detail: string; state: TaskState }[] = [];
    const sup = createTaskSupervisor({
      connect: () => Promise.resolve(db),
      spawn: async next => {
        await updateTaskFields(db, next.id, { state: 'open' }, NO_EMBED);
        return TaskSpawn.worked;
      },
      dispatchCap: { max: 1, windowMs: 3_600_000 },
      heldOut: id => id === String(blocker.id),
      onState: (state, detail) => void states.push({ detail, state }),
    });
    sup.start();
    await until(() => states.some(s => s.state === TaskState.supervised));
    const line = states.find(s => s.state === TaskState.supervised)?.detail ?? '';
    expect(line).toContain(`${String(stuck.id)} was dispatched 1 times`);
    expect(line).toContain('1 blocked by unfinished work');
    await sup.stop();
  });

  it('serves the task again once its oldest dispatch leaves the window', async () => {
    const stuck = await insertTask(
      db,
      { title: 'keeps coming back', summary: 'stuck', state: 'in_progress' },
      NO_EMBED,
    );
    const seen: string[] = [];
    const sup = createTaskSupervisor({
      connect: () => Promise.resolve(db),
      spawn: async next => {
        seen.push(String(next.id));
        if (seen.length === 3) await updateTaskFields(db, next.id, { state: 'done' }, NO_EMBED);
        return TaskSpawn.worked;
      },
      dispatchCap: { max: 2, windowMs: 500 },
    });
    sup.start();
    await until(() => seen.length === 3);
    expect(seen).toEqual([String(stuck.id), String(stuck.id), String(stuck.id)]);
    await sup.stop();
  });

  it('keeps serving a parent that files one subtask per run, past the cap', async () => {
    // msg:yvd20empoeq6fpe0h7ld, 2026-10-06: a parent task (task:kbuyah…) filed one child per
    // run and came back after each; the sixth come-back hit the cap and the lane sat idle beside it.
    const parent = await insertTask(
      db,
      { title: 'one child per run', summary: 'parent' },
      NO_EMBED,
    );
    const seen: string[] = [];
    const states: TaskState[] = [];
    let filed = 0;
    const sup = createTaskSupervisor({
      connect: () => Promise.resolve(db),
      spawn: async next => {
        seen.push(String(next.id));
        if (String(next.id) !== String(parent.id)) {
          await updateTaskFields(db, next.id, { state: 'done' }, NO_EMBED);
        } else if (filed < 4) {
          filed += 1;
          await insertTask(
            db,
            { title: `child ${filed}`, summary: 'child', parent: parent.id },
            NO_EMBED,
          );
          await updateTaskFields(db, next.id, { state: 'open' }, NO_EMBED);
        } else {
          await updateTaskFields(db, next.id, { state: 'done' }, NO_EMBED);
        }
        return TaskSpawn.worked;
      },
      dispatchCap: { max: 2, windowMs: 3_600_000 },
      onState: state => void states.push(state),
    });
    sup.start();
    await until(() => seen.filter(id => id === String(parent.id)).length === 5);
    await settle();
    expect(seen.filter(id => id === String(parent.id))).toHaveLength(5);
    expect(states).not.toContain(TaskState.supervised);
    expect((await getTask(db, parent.id))?.state).toBe('done');
    await sup.stop();
  });

  it('does not count a capped run that was rerouted, so the stand-in gets the claimed task', async () => {
    // msg:s1qauhbehh4hfueqvqco, 2026-10-06: the account cap rerouted the sixth dispatch of
    // task:54l2s0…, the cap then hid it from the stand-in, and it sat `in_progress` with no worker.
    const task = await insertTask(db, { title: 'capped account', summary: 'capped' }, NO_EMBED);
    const seen: string[] = [];
    const sup = createTaskSupervisor({
      connect: () => Promise.resolve(db),
      spawn: async next => {
        seen.push(String(next.state));
        if (seen.length === 1) return TaskSpawn.rerouted;
        await updateTaskFields(db, next.id, { state: 'done' }, NO_EMBED);
        return TaskSpawn.worked;
      },
      dispatchCap: { max: 1, windowMs: 3_600_000 },
    });
    sup.start();
    await until(() => seen.length === 2);
    expect(seen).toEqual(['open', 'in_progress']);
    await sup.stop();
  });
});

/**
 * A task whose worker session ends the same way twice in a row comes to the user as a question
 * instead of being released and dispatched a third time (task na2t2z5uthux11ecju7s). The count is
 * pure (`same-way-exits.ts`); the wiring lives in the host's `ruleOnStalledExit`, read as source
 * here because the host is not constructible in a test.
 */
describe('a worker session that ended the same way twice', () => {
  const capped = 'stopped at the context hard cap; stderr ended with:\nrequest req_1';
  const cappedAgain = 'stopped at the context hard cap; stderr ended with:\nrequest req_2';

  it('counts the second identical ending as 2, whatever the stderr tail says', async () => {
    const streaks: SameWayStreaks = new Map();
    expect(countSameWay(streaks, 'task:t1', capped)).toBe(1);
    expect(countSameWay(streaks, 'task:t1', cappedAgain)).toBe(SAME_WAY_EXITS_BEFORE_THE_USER);
  });

  it('starts over at 1 when the second run ended a different way, so it is released normally', async () => {
    const streaks: SameWayStreaks = new Map();
    expect(countSameWay(streaks, 'task:t1', capped)).toBe(1);
    expect(countSameWay(streaks, 'task:t1', 'exited with code 1; nothing on stderr')).toBe(1);
    expect(countSameWay(streaks, 'task:t1', capped)).toBe(1);
  });

  it('keeps each lane and subject apart', async () => {
    const streaks: SameWayStreaks = new Map();
    countSameWay(streaks, 'task:t1', capped);
    expect(countSameWay(streaks, 'task:t2', capped)).toBe(1);
    expect(countSameWay(streaks, 'validate:t1', capped)).toBe(1);
  });

  it('asks the user with how the runs ended and what the task is', async () => {
    const q = sameWayQuestion({
      title: 'Fix the meter',
      way: endedWay(capped),
      count: 2,
      reason: 'a one-off',
    });
    expect(q.ask).toContain('The last 2 workers on the task "Fix the meter"');
    expect(q.ask).toContain('stopped at the context hard cap');
    expect(q.summary).toContain('stopped at the context hard cap');
  });

  it('turns the judge release into a parked question in the spawn path', async () => {
    const host = readFileSync(new URL('index.ts', import.meta.url), 'utf8');
    const fn = host.slice(host.indexOf('async function ruleOnStalledExit('));
    const body = fn.slice(0, fn.indexOf('\n}\n'));
    expect(body).toContain('countSameWay(s.sameWayExits, key, result.ended)');
    expect(body).toMatch(/s\.pendingFreeze\[lane\] = repeated\s*\?\s*sameWayQuestion\(/);
    expect(body).toContain("release: verdict.action === 'release' && !repeated");
    const clear = host.slice(host.indexOf('function clearExitStreak('));
    expect(clear.slice(0, clear.indexOf('\n}\n'))).toContain('s.sameWayExits.delete(');
  });
});

describe('task supervisor — a run the server failed is not an attempt', () => {
  // Supervisor reports 2026-10-17 (err_2086ecf9, err_99e6bbe1, err_c6b69341): runs died 1-3s in on
  // opencode's "Unexpected server error" before any tracker call, and each one was charged to the
  // task like a worker that did nothing. The host reports such a run as `crashed` (lone) or
  // `serverDown` (a streak); the lane must neither count it nor re-serve it hot.

  it('does not count a crashed run against the dispatch cap, and serves the task again', async () => {
    const task = await insertTask(db, { title: 'finished work', summary: 'crash' }, NO_EMBED);
    const at: number[] = [];
    let done = false;
    const sup = createTaskSupervisor({
      connect: () => Promise.resolve(db),
      spawn: async next => {
        at.push(Date.now());
        await settle(5);
        if (at.length === 1) return TaskSpawn.crashed;
        await updateTaskFields(db, next.id, { state: 'done' }, NO_EMBED);
        done = true;
        return TaskSpawn.worked;
      },
      // One dispatch allowed: counted, the crash alone would cap the task and the retry never runs.
      dispatchCap: { max: 1, windowMs: 3_600_000 },
      serverErrorWaitMs: { retry: 300, pause: 5_000 },
    });
    sup.start();
    await until(() => done);
    expect(at).toHaveLength(2);
    expect((await getTask(db, task.id))?.state).toBe('done');
    await sup.stop();
  });

  it('backs off before re-serving a crashed task, and says it was the infrastructure', async () => {
    await insertTask(db, { title: 'finished work', summary: 'crash' }, NO_EMBED);
    const at: number[] = [];
    let done = false;
    const details: string[] = [];
    const sup = createTaskSupervisor({
      connect: () => Promise.resolve(db),
      spawn: async next => {
        at.push(Date.now());
        await settle(5);
        if (at.length === 1) return TaskSpawn.crashed;
        await updateTaskFields(db, next.id, { state: 'done' }, NO_EMBED);
        done = true;
        return TaskSpawn.worked;
      },
      serverErrorWaitMs: { retry: 400, pause: 5_000 },
      onState: (_state, detail) => details.push(detail),
    });
    sup.start();
    await until(() => done);
    expect(at[1] - at[0]).toBeGreaterThanOrEqual(400);
    const line = details.find(d => d.includes('infrastructure'));
    expect(line).toContain('not counted against the task');
    expect(waitLine(details)).toBeUndefined();
    await sup.stop();
  });

  it('pauses longer on a server that is down, still without counting the runs', async () => {
    await insertTask(db, { title: 'finished work', summary: 'crash' }, NO_EMBED);
    const at: number[] = [];
    let done = false;
    const sup = createTaskSupervisor({
      connect: () => Promise.resolve(db),
      spawn: async next => {
        at.push(Date.now());
        await settle(5);
        if (at.length <= 2) return TaskSpawn.serverDown;
        await updateTaskFields(db, next.id, { state: 'done' }, NO_EMBED);
        done = true;
        return TaskSpawn.worked;
      },
      dispatchCap: { max: 1, windowMs: 3_600_000 },
      serverErrorWaitMs: { retry: 10, pause: 500 },
    });
    sup.start();
    await until(() => done);
    expect(at).toHaveLength(3);
    expect(at[1] - at[0]).toBeGreaterThanOrEqual(500);
    await sup.stop();
  });
});

describe('task supervisor — parallel lanes in recipe spaces', () => {
  const PASSING = {
    setup:
      'mkdir -p "$GUIDE_SPACE" "$GUIDE_SPACE.base" && cp -R "$GUIDE_SOURCE/." "$GUIDE_SPACE" && cp -R "$GUIDE_SOURCE/." "$GUIDE_SPACE.base"',
    contribute:
      'cd "$GUIDE_SPACE" && for f in *; do if ! cmp -s "$f" "$GUIDE_SPACE.base/$f" && ! cmp -s "$GUIDE_SOURCE/$f" "$GUIDE_SPACE.base/$f"; then exit 1; fi; done; cp -R "$GUIDE_SPACE/." "$GUIDE_SOURCE"',
    conflict:
      'cd "$GUIDE_SPACE" && for f in *; do if ! cmp -s "$f" "$GUIDE_SPACE.base/$f" && ! cmp -s "$GUIDE_SOURCE/$f" "$GUIDE_SPACE.base/$f"; then echo "$f"; fi; done',
    teardown: 'rm -rf "$GUIDE_SPACE" "$GUIDE_SPACE.base"',
  };
  const project = (recipe?: unknown): string => {
    const dir = mkdtempSync(join(tmpdir(), 'task-sup-lanes-'));
    if (recipe !== undefined) {
      writeFileSync(join(dir, 'seed.txt'), 'seed\n');
      mkdirSync(join(dir, '.guide'), { recursive: true });
      writeFileSync(join(dir, RECIPE_PATH), JSON.stringify(recipe));
      recordSetupCost(dir, 1);
    }
    return dir;
  };
  const laneRecorder = () => {
    let live = 0;
    const log = { maxLive: 0, cwds: new Map<string, string>() };
    const spawn = async (task: { id: unknown }, cwd?: string): Promise<TaskSpawn> => {
      live++;
      log.maxLive = Math.max(log.maxLive, live);
      log.cwds.set(String(task.id), cwd ?? '');
      try {
        await settle(300);
        await updateTaskFields(db, task.id as never, { state: 'done' }, NO_EMBED);
        return TaskSpawn.worked;
      } finally {
        live--;
      }
    };
    return { log, spawn };
  };
  /** The board tasks the supervisor filed itself (a broken recipe files a repair task). */
  const repairTasks = async () =>
    (await db.query<[{ id: unknown }[]]>("SELECT id FROM task WHERE verify CONTAINS 'Recipe self-test passes'"))[0];
  const run = async (projectDir: string, tags: string[][]) => {
    for (const [i, t] of tags.entries())
      await insertTask(db, { title: `lane task ${i}`, summary: `l${i}`, tags: t }, NO_EMBED);
    const repairs = (await repairTasks()).length;
    const rec = laneRecorder();
    const sup = createTaskSupervisor({
      connect: () => Promise.resolve(db),
      spawn: rec.spawn,
      projectDir,
      lanes: 2,
    });
    sup.start();
    const filed = async () => (await repairTasks()).length - repairs;
    await until(async () => rec.log.cwds.size === tags.length + (await filed()) && sup.state() === TaskState.idle, 10_000);
    await sup.stop();
    const repairIds = new Set((await repairTasks()).map(r => String(r.id)));
    const own = new Map([...rec.log.cwds].filter(([id]) => !repairIds.has(id)));
    return { maxLive: rec.log.maxLive, cwds: own, repairsFiled: await filed() };
  };

  it('two disjoint-tag tasks run at once, each in its own recipe space', async () => {
    const dir = project(PASSING);
    const log = await run(dir, [['area-a'], ['area-b']]);
    rmSync(dir, { recursive: true, force: true });
    expect(log.cwds.size).toBe(2);
    expect(log.maxLive).toBe(2);
    const cwds = [...log.cwds.values()];
    expect(cwds.every(c => c !== dir && c.length > 0)).toBe(true);
    expect(new Set(cwds).size).toBe(2);
  });

  it('a worker taken over from a previous window fills one lane, not all of them', async () => {
    const dir = project(PASSING);
    await insertTask(db, { title: 'lane task beside adopted', summary: 'la', tags: ['area-a'] }, NO_EMBED);
    let endAdopted: () => void = () => undefined;
    let pending = true;
    const rec = laneRecorder();
    const sup = createTaskSupervisor({
      connect: () => Promise.resolve(db),
      adopted: () => {
        if (!pending) return undefined;
        pending = false;
        return { subject: 'task:adoptedelsewhere0001', done: new Promise<void>(r => (endAdopted = r)) };
      },
      spawn: rec.spawn,
      projectDir: dir,
      lanes: 2,
    });
    sup.start();
    await until(() => rec.log.cwds.size === 1, 10_000);
    expect(rec.log.cwds.size).toBe(1);
    endAdopted();
    await sup.stop();
    rmSync(dir, { recursive: true, force: true });
  });

  it('parallel proven after start: lanes re-read without restart, board names why it was 1', async () => {
    const dir = project(PASSING);
    writeFileSync(join(dir, '.guide', 'parallel-state.json'), JSON.stringify({ parallel: true, history: [] }));
    const rec = laneRecorder();
    const sup = createTaskSupervisor({
      connect: () => Promise.resolve(db),
      spawn: rec.spawn,
      projectDir: dir,
      lanes: 2,
    });
    sup.start();
    await until(() => sup.state() === TaskState.idle, 10_000);
    const before = sup.parallelView();
    expect(before.lanes).toBe(1);
    expect(before.lanesWhy).toMatch(/self-test/);
    recordSetupCost(dir, 1);
    await insertTask(db, { title: 'late lane a', summary: 'za', tags: ['area-a'] }, NO_EMBED);
    await insertTask(db, { title: 'late lane b', summary: 'zb', tags: ['area-b'] }, NO_EMBED);
    await until(() => rec.log.cwds.size === 2 && sup.state() === TaskState.idle, 10_000);
    const after = sup.parallelView();
    await sup.stop();
    rmSync(dir, { recursive: true, force: true });
    expect(rec.log.maxLive).toBe(2);
    expect(after.lanes).toBe(2);
    expect(after.lanesWhy).toBeUndefined();
  });

  for (const [how, off] of [
    ['impossible-verdict', (d: string) => recordImpossible(d, 'shared global cache')],
    ['broken hand-back', (d: string) => reportHandBackFailure(d, 'hand-back failed')],
  ] as const) {
    it(`parallel switched off by ${how}: board view drops to one lane with no spawn`, async () => {
      const dir = project(PASSING);
      writeFileSync(join(dir, '.guide', 'parallel-state.json'), JSON.stringify({ parallel: true, history: [] }));
      recordSetupCost(dir, 1);
      const sup = createTaskSupervisor({ connect: () => Promise.resolve(db), spawn: laneRecorder().spawn, projectDir: dir, lanes: 2 });
      sup.start();
      await until(() => sup.state() === TaskState.idle && sup.parallelView().lanes === 2, 10_000);
      const before = sup.parallelView().lanes;
      off(dir);
      const after = sup.parallelView().lanes;
      await sup.stop();
      rmSync(dir, { recursive: true, force: true });
      expect(before).toBe(2);
      expect(after).toBe(1);
    });
  }

  it('lane count changed mid-run: raise and lower take effect without restart', async () => {
    const dir = project(PASSING);
    let wanted = 1;
    const rec = laneRecorder();
    const sup = createTaskSupervisor({
      connect: () => Promise.resolve(db),
      spawn: rec.spawn,
      projectDir: dir,
      lanes: () => wanted,
    });
    sup.start();
    await until(() => sup.state() === TaskState.idle, 10_000);
    expect(sup.parallelView().lanes).toBe(1);
    wanted = 2;
    await insertTask(db, { title: 'raise a', summary: 'ra', tags: ['area-a'] }, NO_EMBED);
    await insertTask(db, { title: 'raise b', summary: 'rb', tags: ['area-b'] }, NO_EMBED);
    await until(() => rec.log.cwds.size === 2 && sup.state() === TaskState.idle, 10_000);
    expect(rec.log.maxLive).toBe(2);
    wanted = 1;
    rec.log.maxLive = 0;
    await insertTask(db, { title: 'lower a', summary: 'la', tags: ['area-a'] }, NO_EMBED);
    await insertTask(db, { title: 'lower b', summary: 'lb', tags: ['area-b'] }, NO_EMBED);
    await until(() => rec.log.cwds.size === 4 && sup.state() === TaskState.idle, 10_000);
    const after = sup.parallelView();
    await sup.stop();
    rmSync(dir, { recursive: true, force: true });
    expect(rec.log.maxLive).toBe(1);
    expect(after.lanes).toBe(1);
    expect(after.lanesWhy).toMatch(/taskLanes is 1/);
  });

  it('two same-tag tasks run one after the other', async () => {
    const dir = project(PASSING);
    const log = await run(dir, [['area-a'], ['area-a', 'x']]);
    rmSync(dir, { recursive: true, force: true });
    expect(log.cwds.size).toBe(2);
    expect(log.maxLive).toBe(1);
  });

  it('failing recipe with lanes 2: the fallback reason reaches onState', async () => {
    const dir = project({ ...PASSING, setup: 'echo boom-setup >&2; exit 3' });
    const own = await insertTask(db, { title: 'lane task f', summary: 'lf', tags: ['area-a'] }, NO_EMBED);
    const rec = laneRecorder();
    const details: string[] = [];
    const sup = createTaskSupervisor({
      connect: () => Promise.resolve(db),
      spawn: rec.spawn,
      projectDir: dir,
      lanes: 2,
      onState: (_s, d) => details.push(d),
    });
    sup.start();
    await until(() => rec.log.cwds.has(String(own.id)) && sup.state() === TaskState.idle, 10_000);
    await sup.stop();
    rmSync(dir, { recursive: true, force: true });
    expect(rec.log.cwds.get(String(own.id))).toBe(dir);
    expect(details.some(d => /real tree/.test(d) && /setup failed/.test(d))).toBe(true);
  });

  it('no recipe: one lane, in the real tree', async () => {
    const dir = project();
    const log = await run(dir, [['area-a'], ['area-b']]);
    rmSync(dir, { recursive: true, force: true });
    expect(log.maxLive).toBe(1);
    expect([...log.cwds.values()]).toEqual([dir, dir]);
  });

  it('passing recipe: lanes open and setup cost is recorded in the project', async () => {
    const dir = project(PASSING);
    const log = await run(dir, [['area-a'], ['area-b']]);
    const state = JSON.parse(readFileSync(join(dir, '.guide', 'parallel-state.json'), 'utf8'));
    rmSync(dir, { recursive: true, force: true });
    expect(log.maxLive).toBe(2);
    expect(typeof state.setupCostMs).toBe('number');
    expect(state.setupCostMs).toBeGreaterThanOrEqual(0);
  });

  it('failing recipe: exactly one lane, in the real tree', async () => {
    const dir = project({ ...PASSING, setup: 'exit 3' });
    const log = await run(dir, [['area-a'], ['area-b']]);
    rmSync(dir, { recursive: true, force: true });
    expect(log.maxLive).toBe(1);
    expect([...log.cwds.values()]).toEqual([dir, dir]);
    expect(log.repairsFiled).toBe(1);
  });

  it('copy-only recipe fails self-test: exactly one lane', async () => {
    const dir = project({
      ...PASSING,
      contribute: 'cp -R "$GUIDE_SPACE/." "$GUIDE_SOURCE"',
      conflict: 'true',
    });
    const log = await run(dir, [['area-a'], ['area-b']]);
    rmSync(dir, { recursive: true, force: true });
    expect(log.maxLive).toBe(1);
    expect([...log.cwds.values()]).toEqual([dir, dir]);
    expect(log.repairsFiled).toBe(1);
  });
});

describe('task supervisor — lane spaces: orphans, landing order, sync points', () => {
  const changed =
    'cd "$GUIDE_SPACE" && for f in *; do cmp -s "$f" "$GUIDE_SPACE.base/$f" || echo "$f"; done';
  /** Copying recipe; every step appends `<step> <space>` to `log` so a test can order them. */
  const recipe = (log: string) => ({
    setup:
      'mkdir -p "$GUIDE_SPACE" "$GUIDE_SPACE.base" && cp -R "$GUIDE_SOURCE/." "$GUIDE_SPACE" && cp -R "$GUIDE_SOURCE/." "$GUIDE_SPACE.base"',
    conflict: `echo "sync $GUIDE_SPACE" >> '${log}'; ${changed} | while read f; do cmp -s "$GUIDE_SOURCE/$f" "$GUIDE_SPACE.base/$f" || echo "$f"; done`,
    contribute: `echo "sync $GUIDE_SPACE" >> '${log}'; bad=$(${changed} | while read f; do cmp -s "$GUIDE_SOURCE/$f" "$GUIDE_SPACE.base/$f" || echo "$f"; done); [ -z "$bad" ] || exit 1; ${changed} | while read f; do cp "$GUIDE_SPACE/$f" "$GUIDE_SOURCE/$f"; done`,
    teardown: `echo "teardown $GUIDE_SPACE" >> '${log}'; rm -rf "$GUIDE_SPACE" "$GUIDE_SPACE.base"`,
  });
  const project = () => {
    const dir = mkdtempSync(join(tmpdir(), 'task-sup-spaces-'));
    const log = join(dir, '..', `${dir.split('/').pop()}.log`);
    writeFileSync(log, '');
    writeFileSync(join(dir, 'seed.txt'), 'seed\n');
    mkdirSync(join(dir, '.guide'), { recursive: true });
    writeFileSync(join(dir, RECIPE_PATH), JSON.stringify(recipe(log)));
    recordSetupCost(dir, 1);
    return { dir, log, lines: () => readFileSync(log, 'utf8').trim().split('\n') };
  };
  const orphan = (dir: string, pid: number) => {
    const root = mkdtempSync(join(tmpdir(), 'guide-lane-'));
    mkdirSync(join(root, 'space'));
    writeFileSync(join(root, 'space', 'half-edit.txt'), 'x');
    writeFileSync(join(root, 'owner.json'), JSON.stringify({ project: dir, pid }));
    return root;
  };
  const exists = (p: string) => {
    try {
      readFileSync(join(p, 'owner.json'));
      return true;
    } catch {
      return false;
    }
  };

  it('a space a killed lane left behind is torn down and removed at start; a live one is kept', async () => {
    const { dir, lines } = project();
    const dead = spawnSync('true').pid!;
    const left = orphan(dir, dead);
    const live = orphan(dir, process.pid);
    const sup = createTaskSupervisor({
      connect: () => Promise.resolve(db),
      spawn: async () => TaskSpawn.worked,
      projectDir: dir,
      lanes: 2,
    });
    sup.start();
    await until(() => !exists(left), 10_000);
    await sup.stop();
    expect(lines()).toContain(`teardown ${join(left, 'space')}`);
    expect(exists(live)).toBe(true);
    rmSync(live, { recursive: true, force: true });
    rmSync(dir, { recursive: true, force: true });
  });

  it('the validate lane can find a lane space as soon as its worker completes, before the worker exits', async () => {
    const { dir } = project();
    await insertTask(db, { title: 'space early', summary: 'early', tags: ['area-a'] }, NO_EMBED);
    const spaces = new Map<string, string>();
    const seen: (string | undefined)[] = [];
    let done = false;
    const sup = createTaskSupervisor({
      connect: () => Promise.resolve(db),
      projectDir: dir,
      lanes: 2,
      laneSpace: (id, cwd) => (cwd ? spaces.set(id, cwd) : spaces.delete(id)),
      // The worker completes (row `validating`) and is still running when the validate lane looks.
      spawn: async (task, cwd) => {
        writeFileSync(join(cwd!, 'edit.txt'), 'x');
        await updateTaskFields(db, task.id as never, { state: 'validating' }, NO_EMBED);
        seen.push(spaces.get(String(task.id)));
        await updateTaskFields(db, task.id as never, { state: 'done' }, NO_EMBED);
        done = true;
        return TaskSpawn.worked;
      },
      awaitVerdict: async () => true,
    });
    sup.start();
    await until(() => done, 10_000);
    await sup.stop();
    expect(seen[0]).toMatch(/guide-lane-.*space$/);
    expect(spaces.size).toBe(0);
    rmSync(dir, { recursive: true, force: true });
  });

  it('a task waiting on another is served only once that one has landed, not when it is approved', async () => {
    const { dir } = project();
    writeFileSync(join(dir, 'a.txt'), 'seed\n');
    const a = await insertTask(db, { title: 'dep A', summary: 'A', tags: ['area-a'] }, NO_EMBED);
    await insertTask(
      db,
      { title: 'dep B', summary: 'B', tags: ['area-b'], blocked_by: [a.id] },
      NO_EMBED,
    );
    const seenAtB: string[] = [];
    const spawn = async (
      task: { id: unknown; title?: string },
      cwd?: string,
    ): Promise<TaskSpawn> => {
      if (task.title === 'dep A') {
        writeFileSync(join(cwd!, 'a.txt'), 'from A\n');
        await updateTaskFields(db, task.id as never, { state: 'done' }, NO_EMBED);
        // Approved, change still in its space.
        await settle(800);
      } else {
        seenAtB.push(readFileSync(join(dir, 'a.txt'), 'utf8'));
        await updateTaskFields(db, task.id as never, { state: 'done' }, NO_EMBED);
      }
      return TaskSpawn.worked;
    };
    const sup = createTaskSupervisor({
      connect: () => Promise.resolve(db),
      spawn,
      projectDir: dir,
      lanes: 2,
    });
    sup.start();
    await until(() => seenAtB.length > 0, 15_000).catch(() => undefined);
    await sup.stop();
    rmSync(dir, { recursive: true, force: true });
    expect(seenAtB).toEqual(['from A\n']);
  });

  it('no sync step touches a lane space while its worker is still editing', async () => {
    const { dir, log, lines } = project();
    for (const t of ['area-a', 'area-b', 'area-c'])
      await insertTask(db, { title: `sync ${t}`, summary: t, tags: [t] }, NO_EMBED);
    let ran = 0;
    const spawn = async (
      task: { id: unknown; title?: string },
      cwd?: string,
    ): Promise<TaskSpawn> => {
      appendFileSync(log, `edit-start ${cwd}\n`);
      await settle(300);
      writeFileSync(join(cwd!, `${String(task.title).slice(-1)}.txt`), 'x');
      await updateTaskFields(db, task.id as never, { state: 'done' }, NO_EMBED);
      appendFileSync(log, `edit-end ${cwd}\n`);
      ran++;
      return TaskSpawn.worked;
    };
    const sup = createTaskSupervisor({
      connect: () => Promise.resolve(db),
      spawn,
      projectDir: dir,
      lanes: 2,
    });
    sup.start();
    await until(() => ran === 3 && sup.state() === TaskState.idle, 15_000);
    await settle(300);
    await sup.stop();
    const all = lines();
    rmSync(dir, { recursive: true, force: true });
    const editing = new Set<string>();
    const midEdit: string[] = [];
    let syncs = 0;
    for (const l of all) {
      const [step, space] = [l.slice(0, l.indexOf(' ')), l.slice(l.indexOf(' ') + 1)];
      if (step === 'edit-start') editing.add(space);
      else if (step === 'edit-end') editing.delete(space);
      else if (step === 'sync' && editing.has(space)) midEdit.push(l);
      if (step === 'sync' && all.includes(`edit-start ${space}`)) syncs++;
    }
    expect(syncs).toBeGreaterThanOrEqual(3);
    expect(midEdit).toEqual([]);
  });
});

describe('task supervisor — finished lane change lands in source', () => {
  // Hands back only the files this space changed; refuses when the source moved under the same file.
  const changed =
    'cd "$GUIDE_SPACE" && for f in *; do cmp -s "$f" "$GUIDE_SPACE.base/$f" || echo "$f"; done';
  const RECIPE = {
    setup:
      'mkdir -p "$GUIDE_SPACE" "$GUIDE_SPACE.base" && cp -R "$GUIDE_SOURCE/." "$GUIDE_SPACE" && cp -R "$GUIDE_SOURCE/." "$GUIDE_SPACE.base"',
    conflict: `${changed} | while read f; do cmp -s "$GUIDE_SOURCE/$f" "$GUIDE_SPACE.base/$f" || echo "$f"; done`,
    contribute: `bad=$(${changed} | while read f; do cmp -s "$GUIDE_SOURCE/$f" "$GUIDE_SPACE.base/$f" || echo "$f"; done); [ -z "$bad" ] || exit 1; ${changed} | while read f; do cp "$GUIDE_SPACE/$f" "$GUIDE_SOURCE/$f"; done`,
    teardown: 'rm -rf "$GUIDE_SPACE" "$GUIDE_SPACE.base"',
  };
  const project = (): string => {
    const dir = mkdtempSync(join(tmpdir(), 'task-sup-land-'));
    for (const f of ['a.txt', 'b.txt', 'shared.txt']) writeFileSync(join(dir, f), 'seed\n');
    mkdirSync(join(dir, '.guide'), { recursive: true });
    writeFileSync(join(dir, RECIPE_PATH), JSON.stringify(RECIPE));
    recordSetupCost(dir, 1);
    return dir;
  };
  /** Each worker writes its own line into `file` inside the cwd it was given, then finishes. */
  const run = async (dir: string, work: { tag: string; file: string; text: string }[]) => {
    const spawns = new Map<string, number>();
    let live = 0;
    let maxLive = 0;
    const byTitle = new Map(work.map((w, i) => [`land ${i}`, w]));
    for (const [i, w] of work.entries())
      await insertTask(db, { title: `land ${i}`, summary: `land ${i}`, tags: [w.tag] }, NO_EMBED);
    const spawn = async (
      task: { id: unknown; title?: string },
      cwd?: string,
    ): Promise<TaskSpawn> => {
      const w = byTitle.get(String(task.title))!;
      spawns.set(w.text, (spawns.get(w.text) ?? 0) + 1);
      maxLive = Math.max(maxLive, ++live);
      try {
        await settle(300);
        writeFileSync(join(cwd!, w.file), w.text);
        await updateTaskFields(db, task.id as never, { state: 'done' }, NO_EMBED);
        return TaskSpawn.worked;
      } finally {
        live--;
      }
    };
    const sup = createTaskSupervisor({
      connect: () => Promise.resolve(db),
      spawn,
      projectDir: dir,
      lanes: 2,
    });
    sup.start();
    await until(
      () =>
        [...spawns.values()].reduce((a, b) => a + b, 0) >= work.length &&
        sup.state() === TaskState.idle,
      15_000,
    );
    await settle(300);
    await sup.stop();
    return { spawns, maxLive };
  };

  it('two concurrent lanes on disjoint changes both land in source', async () => {
    const dir = project();
    const r = await run(dir, [
      { tag: 'area-a', file: 'a.txt', text: 'from A\n' },
      { tag: 'area-b', file: 'b.txt', text: 'from B\n' },
    ]);
    const a = readFileSync(join(dir, 'a.txt'), 'utf8');
    const b = readFileSync(join(dir, 'b.txt'), 'utf8');
    const shared = readFileSync(join(dir, 'shared.txt'), 'utf8');
    rmSync(dir, { recursive: true, force: true });
    expect(r.maxLive).toBe(2);
    expect([a, b, shared]).toEqual(['from A\n', 'from B\n', 'seed\n']);
    expect([...r.spawns.values()]).toEqual([1, 1]);
  });

  it('an overlapping pair lands one and requeues the other; source stays whole', async () => {
    const dir = project();
    const r = await run(dir, [
      { tag: 'area-a', file: 'shared.txt', text: 'from A\n' },
      { tag: 'area-b', file: 'shared.txt', text: 'from B\n' },
    ]);
    const shared = readFileSync(join(dir, 'shared.txt'), 'utf8');
    const others = [
      readFileSync(join(dir, 'a.txt'), 'utf8'),
      readFileSync(join(dir, 'b.txt'), 'utf8'),
    ];
    rmSync(dir, { recursive: true, force: true });
    expect(r.maxLive).toBe(2);
    // One ran once and landed; the other conflicted, went back to the queue and ran again on the fresh source.
    expect([...r.spawns.values()].sort()).toEqual([1, 2]);
    const rerun = [...r.spawns.entries()].find(([, n]) => n === 2)![0];
    expect(shared).toBe(rerun);
    expect(others).toEqual(['seed\n', 'seed\n']);
  });
});

describe('task supervisor — the weaver resolves a landing conflict', () => {
  const changed =
    'cd "$GUIDE_SPACE" && for f in *; do cmp -s "$f" "$GUIDE_SPACE.base/$f" || echo "$f"; done';
  const RECIPE = {
    setup:
      'mkdir -p "$GUIDE_SPACE" "$GUIDE_SPACE.base" && cp -R "$GUIDE_SOURCE/." "$GUIDE_SPACE" && cp -R "$GUIDE_SOURCE/." "$GUIDE_SPACE.base"',
    conflict: `${changed} | while read f; do cmp -s "$GUIDE_SOURCE/$f" "$GUIDE_SPACE.base/$f" || echo "$f"; done`,
    contribute: `bad=$(${changed} | while read f; do cmp -s "$GUIDE_SOURCE/$f" "$GUIDE_SPACE.base/$f" || echo "$f"; done); [ -z "$bad" ] || exit 1; ${changed} | while read f; do cp "$GUIDE_SPACE/$f" "$GUIDE_SOURCE/$f"; done`,
    teardown: 'rm -rf "$GUIDE_SPACE" "$GUIDE_SPACE.base"',
  };
  type Verdict = { accept: boolean; gaps?: string[]; incompatible?: string };
  /** Two lanes both edit shared.txt; `verdicts(ids)` scripts the review lane, one verdict per review. */
  const run = async (verdicts: (ids: Record<'A' | 'B', string>) => Verdict[]) => {
    const dir = mkdtempSync(join(tmpdir(), 'task-sup-weaver-'));
    for (const f of ['a.txt', 'b.txt', 'shared.txt']) writeFileSync(join(dir, f), 'seed\n');
    mkdirSync(join(dir, '.guide'), { recursive: true });
    writeFileSync(join(dir, RECIPE_PATH), JSON.stringify(RECIPE));
    recordSetupCost(dir, 1);
    const ids = {} as Record<'A' | 'B', string>;
    for (const k of ['A', 'B'] as const) {
      const t = await insertTask(
        db,
        {
          title: `weaver ${k}`,
          summary: `weaver ${k}`,
          tags: [`area-${k}`],
          acs: [`${k} line kept`],
        },
        NO_EMBED,
      );
      ids[k] = String(t.id);
    }
    const script = verdicts(ids);
    const spawns: string[] = [];
    let live = 0;
    let maxLive = 0;
    const spawn = async (
      task: { id: unknown; title?: string },
      cwd?: string,
    ): Promise<TaskSpawn> => {
      const k = String(task.title).slice(-1);
      spawns.push(k);
      maxLive = Math.max(maxLive, ++live);
      try {
        await settle(k === 'A' ? 300 : 900);
        writeFileSync(join(cwd!, 'shared.txt'), `seed\n${k}\n`);
        await updateTaskFields(db, task.id as never, { state: 'done' }, NO_EMBED);
        return TaskSpawn.worked;
      } finally {
        live--;
      }
    };
    const weaves: { tasks: string[]; gaps?: string[] }[] = [];
    const reviews: { tasks: string[]; acs: string[] }[] = [];
    // The weaver merges both lines in the space and takes the source's file as its new base.
    const weave = async (req: { tasks: { id: string }[]; space: string; gaps?: string[] }) => {
      weaves.push({ tasks: req.tasks.map(t => t.id), ...(req.gaps && { gaps: req.gaps }) });
      writeFileSync(join(`${req.space}.base`, 'shared.txt'), readFileSync(join(dir, 'shared.txt')));
      writeFileSync(join(req.space, 'shared.txt'), 'seed\nA\nB\n');
    };
    const reviewResolution = async (req: { tasks: { id: string; acs?: string[] }[] }) => {
      reviews.push({ tasks: req.tasks.map(t => t.id), acs: req.tasks.flatMap(t => t.acs ?? []) });
      return script[reviews.length - 1] ?? { accept: false };
    };
    const state = async (id: string) =>
      (await db.query<[{ state: string }[]]>(`SELECT state FROM ${id}`))[0][0].state;
    // States each task passed through once both workers had run: a reopen shows as `open`.
    const after = { A: new Set<string>(), B: new Set<string>() };
    let watching = true;
    const watch = (async () => {
      while (watching) {
        if (spawns.length >= 2)
          for (const k of ['A', 'B'] as const) after[k].add(await state(ids[k]));
        await settle(20);
      }
    })();
    const sup = createTaskSupervisor({
      connect: () => Promise.resolve(db),
      spawn,
      weave,
      reviewResolution,
      projectDir: dir,
      lanes: 2,
    });
    sup.start();
    await until(() => spawns.length >= 2 && live === 0 && sup.state() === TaskState.idle, 15_000);
    await settle(500);
    await sup.stop();
    watching = false;
    await watch;
    const out = {
      ids,
      spawns,
      maxLive,
      weaves,
      reviews,
      states: { A: await state(ids.A), B: await state(ids.B) },
      after,
      files: ['a.txt', 'b.txt', 'shared.txt'].map(f => readFileSync(join(dir, f), 'utf8')),
    };
    rmSync(dir, { recursive: true, force: true });
    return out;
  };

  it('one review names both tasks and their ACs; accepted resolution lands, tree whole, parallel on, nobody reopened', async () => {
    const r = await run(() => [{ accept: true }]);
    expect(r.maxLive).toBe(2);
    expect(r.reviews).toHaveLength(1);
    expect([...r.reviews[0].tasks].sort()).toEqual([r.ids.A, r.ids.B].sort());
    expect([...r.reviews[0].acs].sort()).toEqual(['A line kept', 'B line kept']);
    expect(r.files).toEqual(['seed\n', 'seed\n', 'seed\nA\nB\n']);
    expect(r.states).toEqual({ A: 'done', B: 'done' });
    expect([...r.after.A, ...r.after.B]).not.toContain('open');
    // Resolved, not requeued: each task's worker ran once.
    expect([...r.spawns].sort()).toEqual(['A', 'B']);
  });

  it('a rejected resolution goes back to the weaver with the gaps, then lands', async () => {
    const r = await run(() => [{ accept: false, gaps: ['B lost its line'] }, { accept: true }]);
    expect(r.weaves.map(w => w.gaps)).toEqual([undefined, ['B lost its line']]);
    expect(r.reviews).toHaveLength(2);
    expect(r.files[2]).toBe('seed\nA\nB\n');
    expect(r.states).toEqual({ A: 'done', B: 'done' });
  });

  it('a rejection marking one task incompatible reopens that task only', async () => {
    const r = await run(ids => [{ accept: false, incompatible: ids.A }]);
    expect(r.reviews).toHaveLength(1);
    // A went back to work (reopened, served again); B was never reopened.
    expect(r.spawns.filter(k => k === 'A')).toHaveLength(2);
    expect(r.after.B.has('open')).toBe(false);
    expect(r.spawns.filter(k => k === 'B')).toHaveLength(1);
  });
});

describe('task supervisor — validated lane changes land through the weave lane', () => {
  const changed =
    'cd "$GUIDE_SPACE" && for f in *; do cmp -s "$f" "$GUIDE_SPACE.base/$f" || echo "$f"; done';
  const RECIPE = {
    setup:
      'mkdir -p "$GUIDE_SPACE" "$GUIDE_SPACE.base" && cp -R "$GUIDE_SOURCE/." "$GUIDE_SPACE" && cp -R "$GUIDE_SOURCE/." "$GUIDE_SPACE.base"',
    conflict: `${changed} | while read f; do cmp -s "$GUIDE_SOURCE/$f" "$GUIDE_SPACE.base/$f" || echo "$f"; done`,
    // Logs entry and exit of each landing, slowly, so two landings at once would interleave.
    contribute: `mkdir -p "$GUIDE_SOURCE/.guide"; echo in >> "$GUIDE_SOURCE/.guide/land.log"; sleep 0.3; bad=$(${changed} | while read f; do cmp -s "$GUIDE_SOURCE/$f" "$GUIDE_SPACE.base/$f" || echo "$f"; done); [ -z "$bad" ] || exit 1; ${changed} | while read f; do cp "$GUIDE_SPACE/$f" "$GUIDE_SOURCE/$f"; done; echo out >> "$GUIDE_SOURCE/.guide/land.log"`,
    teardown: 'rm -rf "$GUIDE_SPACE" "$GUIDE_SPACE.base"',
  };
  const project = (recipe: unknown = RECIPE): string => {
    const dir = mkdtempSync(join(tmpdir(), 'task-sup-weave-'));
    for (const f of ['a.txt', 'b.txt']) writeFileSync(join(dir, f), 'seed\n');
    mkdirSync(join(dir, '.guide'), { recursive: true });
    if (recipe) {
      writeFileSync(join(dir, RECIPE_PATH), JSON.stringify(recipe));
      recordSetupCost(dir, 1);
    }
    return dir;
  };
  type Work = {
    tag: string;
    file: string;
    text: string;
    approve?: boolean;
    slow?: number;
    runs?: number;
    after?: string;
  };
  const run = async (dir: string, work: Work[]) => {
    const byTitle = new Map(work.map((w, i) => [`weave ${i}`, w]));
    const verdicts: { text: string; cwd: string; sourceHad: string }[] = [];
    const seenMidEdit = new Map<string, string>();
    const cwds = new Map<string, string>();
    const edited = new Set<string>();
    let live = 0;
    let maxLive = 0;
    let finished = 0;
    for (const [i, w] of work.entries())
      await insertTask(db, { title: `weave ${i}`, summary: `weave ${i}`, tags: [w.tag] }, NO_EMBED);
    const spawn = async (
      task: { id: unknown; title?: string },
      cwd?: string,
    ): Promise<TaskSpawn> => {
      const w = byTitle.get(String(task.title))!;
      maxLive = Math.max(maxLive, ++live);
      cwds.set(w.text, cwd!);
      try {
        writeFileSync(join(cwd!, w.file), w.text);
        await settle(w.slow ?? 300);
        if (w.after) await until(() => edited.has(w.after!), 15_000);
        // Still mid-edit: whatever landed meanwhile must not have reached this space.
        const other = w.file === 'a.txt' ? 'b.txt' : 'a.txt';
        seenMidEdit.set(w.text, readFileSync(join(cwd!, other), 'utf8'));
        // What a real completion does: the task waits for the validator.
        await updateTaskFields(db, task.id as never, { state: 'validating' }, NO_EMBED);
        edited.add(w.text);
        return TaskSpawn.worked;
      } finally {
        live--;
        finished++;
      }
    };
    const awaitVerdict = async (
      task: { id: unknown; title?: string },
      cwd: string,
    ): Promise<boolean> => {
      const w = byTitle.get(String(task.title))!;
      verdicts.push({ text: w.text, cwd, sourceHad: readFileSync(join(dir, w.file), 'utf8') });
      const ok = w.approve !== false;
      await updateTaskFields(db, task.id as never, { state: ok ? 'done' : 'open' }, NO_EMBED);
      if (!ok) await updateTaskFields(db, task.id as never, { state: 'feedback' }, NO_EMBED);
      return ok;
    };
    const sup = createTaskSupervisor({
      connect: () => Promise.resolve(db),
      spawn,
      awaitVerdict,
      projectDir: dir,
      lanes: 2,
    });
    sup.start();
    await until(
      () =>
        finished >= work.reduce((n, w) => n + (w.runs ?? 1), 0) && sup.state() === TaskState.idle,
      15_000,
    );
    await settle(500);
    await sup.stop();
    const landLog = (() => {
      try {
        return readFileSync(join(dir, '.guide', 'land.log'), 'utf8')
          .trim()
          .split('\n');
      } catch {
        return [];
      }
    })();
    return { verdicts, seenMidEdit, maxLive, landLog, cwds };
  };

  it('two concurrent lanes are each validated in their own space, then land one at a time', async () => {
    const dir = project();
    const r = await run(dir, [
      { tag: 'area-a', file: 'a.txt', text: 'from A\n' },
      { tag: 'area-b', file: 'b.txt', text: 'from B\n' },
    ]);
    const src = [
      readFileSync(join(dir, 'a.txt'), 'utf8'),
      readFileSync(join(dir, 'b.txt'), 'utf8'),
    ];
    rmSync(dir, { recursive: true, force: true });
    expect(r.maxLive).toBe(2);
    expect(r.verdicts.map(v => v.text).sort()).toEqual(['from A\n', 'from B\n']);
    // Judged in the lane's space, before its change reached the source.
    expect(r.verdicts.every(v => v.cwd !== dir && v.sourceHad === 'seed\n')).toBe(true);
    expect(new Set(r.verdicts.map(v => v.cwd)).size).toBe(2);
    expect(r.landLog).toEqual(['in', 'out', 'in', 'out']);
    expect(src).toEqual(['from A\n', 'from B\n']);
  });

  it('a clean landing keeps the approval: one verdict per task, task stays done', async () => {
    const dir = project();
    const r = await run(dir, [{ tag: 'area-a', file: 'a.txt', text: 'from A\n' }]);
    const [row] = (
      await db.query<[{ state: string }[]]>("SELECT state FROM task WHERE title = 'weave 0'")
    )[0];
    rmSync(dir, { recursive: true, force: true });
    expect(r.verdicts).toHaveLength(1);
    expect(r.landLog).toEqual(['in', 'out']);
    expect(row.state).toBe('done');
  });

  it('a rejected change never lands', async () => {
    const dir = project();
    const r = await run(dir, [{ tag: 'area-a', file: 'a.txt', text: 'from A\n', approve: false }]);
    const a = readFileSync(join(dir, 'a.txt'), 'utf8');
    rmSync(dir, { recursive: true, force: true });
    expect(r.verdicts).toHaveLength(1);
    expect(r.landLog).toEqual([]);
    expect(a).toBe('seed\n');
  });

  it('a lane mid-edit is not synced with a change that landed meanwhile', async () => {
    const dir = project();
    const r = await run(dir, [
      { tag: 'area-a', file: 'a.txt', text: 'from A\n', slow: 100 },
      { tag: 'area-b', file: 'b.txt', text: 'from B\n', slow: 2500 },
    ]);
    const a = readFileSync(join(dir, 'a.txt'), 'utf8');
    rmSync(dir, { recursive: true, force: true });
    // A landed while B was still editing; B's space still holds the seed it started from.
    expect(a).toBe('from A\n');
    expect(r.seenMidEdit.get('from B\n')).toBe('seed\n');
  });

  it.each([
    ['no recipe', null],
    ['failing recipe', { ...RECIPE, setup: 'exit 3' }],
  ])('%s: one task lane in the real tree, no validate-then-weave step', async (_, recipe) => {
    const dir = project(recipe);
    const r = await run(dir, [
      { tag: 'area-a', file: 'a.txt', text: 'from A\n' },
      { tag: 'area-b', file: 'b.txt', text: 'from B\n' },
    ]);
    rmSync(dir, { recursive: true, force: true });
    expect(r.maxLive).toBe(1);
    expect(r.verdicts).toEqual([]);
    expect(r.landLog).toEqual([]);
  });
  const repairs = async () =>
    (
      await db.query<[{ summary: string; title: string }[]]>(
        "SELECT summary, title FROM task WHERE string::contains(summary, 'Repair isolation recipe')",
      )
    )[0];

  it.each([
    ['A', ['a.txt', 'b.txt']],
    ['B', ['b.txt', 'a.txt']],
  ])(
    'validated changes land one at a time, first handed back first (%s first)',
    async (first, order) => {
      const dir = project({
        ...RECIPE,
        contribute: `${RECIPE.contribute} && ${changed} >> "$GUIDE_SOURCE/.guide/order.log"`,
      });
      const r = await run(dir, [
        {
          tag: 'area-a',
          file: 'a.txt',
          text: 'from A\n',
          ...(first === 'B' && { after: 'from B\n' }),
        },
        {
          tag: 'area-b',
          file: 'b.txt',
          text: 'from B\n',
          ...(first === 'A' && { after: 'from A\n' }),
        },
      ]);
      const landed = readFileSync(join(dir, '.guide', 'order.log'), 'utf8')
        .trim()
        .split('\n');
      rmSync(dir, { recursive: true, force: true });
      expect(r.maxLive).toBe(2);
      expect(r.landLog).toEqual(['in', 'out', 'in', 'out']);
      expect(landed).toEqual(order);
    },
  );

  it('a clean landing reruns its checks in the space first; green keeps the approval', async () => {
    const dir = project({
      ...RECIPE,
      rerun:
        'mkdir -p "$GUIDE_SOURCE/.guide"; echo "rerun $(cat "$GUIDE_SPACE/a.txt")" >> "$GUIDE_SOURCE/.guide/land.log"',
    });
    const r = await run(dir, [{ tag: 'area-a', file: 'a.txt', text: 'from A\n' }]);
    const [row] = (
      await db.query<[{ state: string }[]]>("SELECT state FROM task WHERE title = 'weave 0'")
    )[0];
    const a = readFileSync(join(dir, 'a.txt'), 'utf8');
    rmSync(dir, { recursive: true, force: true });
    expect(r.landLog).toEqual(['rerun from A', 'in', 'out']);
    expect(r.verdicts).toHaveLength(1);
    expect(row.state).toBe('done');
    expect(a).toBe('from A\n');
  });

  it('a red rerun does not land the change: the task reopens and lands after a green one', async () => {
    const dir = project({
      ...RECIPE,
      rerun: 'if [ -f "$GUIDE_SOURCE/.guide/red" ]; then rm "$GUIDE_SOURCE/.guide/red"; exit 1; fi',
    });
    writeFileSync(join(dir, '.guide', 'red'), '');
    const r = await run(dir, [{ tag: 'area-a', file: 'a.txt', text: 'from A\n', runs: 2 }]);
    const a = readFileSync(join(dir, 'a.txt'), 'utf8');
    const status = parallelStatus(dir);
    rmSync(dir, { recursive: true, force: true });
    expect(r.verdicts).toHaveLength(2);
    expect(r.landLog).toEqual(['in', 'out']);
    expect(a).toBe('from A\n');
    expect(status.parallel).toBe(true);
  });

  it('a hand-back failure switches parallel off, drains the lane in flight through the weave, then runs one lane, and files a repair task', async () => {
    const dir = project({
      ...RECIPE,
      contribute: `if [ -f "$GUIDE_SOURCE/.guide/break" ]; then rm "$GUIDE_SOURCE/.guide/break"; echo broken; exit 1; fi; ${RECIPE.contribute}`,
    });
    writeFileSync(join(dir, '.guide', 'break'), '');
    const r = await run(dir, [
      { tag: 'area-a', file: 'a.txt', text: 'from A\n', slow: 100 },
      { tag: 'area-b', file: 'b.txt', text: 'from B\n', slow: 2500 },
      { tag: 'area-c', file: 'a.txt', text: 'from C\n', slow: 100 },
    ]);
    const src = [
      readFileSync(join(dir, 'a.txt'), 'utf8'),
      readFileSync(join(dir, 'b.txt'), 'utf8'),
    ];
    const status = parallelStatus(dir);
    const blocks = parallelBlocks(dir);
    const filed = await repairs();
    rmSync(dir, { recursive: true, force: true });
    expect(status.parallel).toBe(false);
    // B was in flight: it still landed through the weave lane.
    expect(r.landLog).toEqual(['in', 'out']);
    expect(src[1]).toBe('from B\n');
    // C started only after the drain: in the real tree, with B already in the source.
    expect(r.cwds.get('from C\n')).toBe(dir);
    expect(r.seenMidEdit.get('from C\n')).toBe('from B\n');
    expect(src[0]).toBe('from C\n');
    expect(filed).toHaveLength(1);
    expect(filed[0].title).toContain('broken');
    expect(blocks).toEqual([]);
  });

  it('a weave that died mid-hand-back switches parallel off at start and files a repair task', async () => {
    const dir = project();
    const dead = spawnSync('true').pid!;
    writeFileSync(
      join(dir, '.guide', 'weave-landing.json'),
      JSON.stringify({ task: 'task:gone', pid: dead }),
    );
    const r = await run(dir, [
      { tag: 'area-a', file: 'a.txt', text: 'from A\n' },
      { tag: 'area-b', file: 'b.txt', text: 'from B\n' },
    ]);
    const status = parallelStatus(dir);
    const filed = await repairs();
    rmSync(dir, { recursive: true, force: true });
    expect(status.parallel).toBe(false);
    expect(r.maxLive).toBe(1);
    expect([...r.cwds.values()]).toEqual([dir, dir]);
    expect(filed).toHaveLength(1);
    expect(filed[0].title).toContain('task:gone');
  });

  it('a single conflict does not switch parallel off', async () => {
    const dir = project();
    await run(dir, [
      { tag: 'area-a', file: 'a.txt', text: 'from A\n', slow: 100 },
      { tag: 'area-b', file: 'a.txt', text: 'from B\n', slow: 600 },
    ]);
    const status = parallelStatus(dir);
    const filed = await repairs();
    rmSync(dir, { recursive: true, force: true });
    expect(status.parallel).toBe(true);
    expect(filed).toEqual([]);
  });
});
