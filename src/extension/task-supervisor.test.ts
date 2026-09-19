import type { Surreal } from 'surrealdb';
import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createMemDb } from '../tracker/db/engine.ts';
import {
  answerTask,
  appendWorkLog,
  getTask,
  insertTask,
  nextLeaf,
  updateTaskFields,
} from '../tracker/db/tasks.ts';
import { createTaskSupervisor, TaskSpawn, TaskState } from './task-supervisor.ts';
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
async function until(cond: () => boolean, ms = 5_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (cond()) return;
    await settle(25);
  }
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

  it('gives up on a task no worker moves instead of respawning on it forever', async () => {
    await insertTask(db, { title: 'a task nobody manages to finish', summary: 'stuck' }, NO_EMBED);
    const seen: string[] = [];
    const sup = createTaskSupervisor({
      connect: () => Promise.resolve(db),
      // A real session that read the work page and returned — the host reports that as `stalled`.
      spawn: async task => {
        seen.push(String(task.id));
        return spawnOfShape(WorkerShapes.readOnly);
      },
      maxAttemptsPerTask: 2,
    });
    sup.start();

    await until(() => sup.state() === TaskState.held);
    expect(seen).toHaveLength(2);
    await settle(300);
    expect(seen).toHaveLength(2);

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
      maxAttemptsPerTask: 2,
    });
    sup.start();

    // Every one of the five offers is served — the cumulative cap stopped at four.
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
      maxAttemptsPerTask: 2,
    });
    sup.start();

    // Five back-to-back dispatches on ONE row, well past the cap, because each one moved it.
    await until(() => seen.length === 5);
    expect(seen).toEqual(Array.from({ length: 5 }, () => String(long.id)));
    await until(() => sup.state() === TaskState.idle);
    expect(states).not.toContain(TaskState.held);

    await sup.stop();
  });

  it('gives up on a task whose workers only ever log what they would do next', async () => {
    // OBSERVED 2026-09-17 on task:tmmhvmhc5ply524j9wp2: 30 consecutive workers resumed, wrote an
    // almost identical "resumed here — next: run the probe" line, returned inside a minute and
    // left the row exactly where it was. The lane used to read that log entry as movement and
    // reset the cap, so it could never fire — 45 minutes of respawning on one task. The session
    // here is that session, transcript and all (`WorkerShapes.resumedAndPlanned`).
    const stuck = await insertTask(
      db,
      { title: 'a task whose workers only plan', summary: 'never moves' },
      NO_EMBED,
    );
    const seen: string[] = [];
    const details: string[] = [];
    const sup = createTaskSupervisor({
      connect: () => Promise.resolve(db),
      spawn: async task => {
        seen.push(String(task.id));
        return spawnOfShape(WorkerShapes.resumedAndPlanned);
      },
      onState: (state, detail) => {
        if (state === TaskState.held) details.push(detail);
      },
      maxAttemptsPerTask: 2,
    });
    sup.start();

    await until(() => details.length > 0);
    expect(seen.length).toBe(2);
    expect(seen.every(id => id === String(stuck.id))).toBe(true);
    // And the board says what actually happened: they logged, they just never did anything.
    expect(details[0]).toContain('a logged next step is not work');

    await sup.stop();
  });

  it('still gives up on a task offered back-to-back, and says how it gave up', async () => {
    await insertTask(db, { title: 'a task nobody manages to finish', summary: 'stuck' }, NO_EMBED);
    const seen: string[] = [];
    const details: string[] = [];
    const sup = createTaskSupervisor({
      connect: () => Promise.resolve(db),
      spawn: async task => {
        seen.push(String(task.id));
        return spawnOfShape(WorkerShapes.readOnly);
      },
      onState: (state, detail) => {
        if (state === TaskState.held) details.push(detail);
      },
      maxAttemptsPerTask: 2,
    });
    sup.start();

    await until(() => sup.state() === TaskState.held);
    expect(seen).toHaveLength(2);
    expect(details[0]).toContain('back-to-back');

    await sup.stop();
  });

  it('names a resumed worker that logged NO progress in the held detail', async () => {
    // THE measured spin (jyq2cjbh1zkl3j2gfdtz): the task was in_progress with a NEXT STEP pending
    // ("run the PWA suite"), and each resumed worker returned without running it and without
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
        work_log: ['wired the injects', 'flipped the four sites — next: run the PWA suite'],
      },
      NO_EMBED,
    );
    const details: string[] = [];
    const sup = createTaskSupervisor({
      connect: () => Promise.resolve(db),
      // The worked-but-motionless worker: it never reached the tracker at all.
      spawn: async () => spawnOfShape(WorkerShapes.silent),
      onState: (state, detail) => {
        if (state === TaskState.held) details.push(detail);
      },
      maxAttemptsPerTask: 2,
    });
    sup.start();

    await until(() => sup.state() === TaskState.held);
    expect(sup.state()).toBe(TaskState.held);
    expect(details[0]).toContain('resume that spins');
    expect(details[0]).toContain('has finished anything or changed anything');
    expect(details[0]).toContain('last log entry:');
    expect(details[0]).toContain('next: run the PWA suite');

    await sup.stop();
  });

  it('does not call a whole streak silent when earlier attempts DID work', async () => {
    // The flip side of the flag. One session split the task — real work, even though it did not
    // finish — and the sessions after it came back with nothing. The held line must say the lane
    // gave up on the RECENT attempts, not pretend nothing was ever done on this task.
    const slow = await insertTask(
      db,
      { title: 'slow but moving', summary: 'resume with work behind it' },
      NO_EMBED,
    );
    await updateTaskFields(
      db,
      slow.id,
      { state: 'in_progress', work_log: ['first step done'] },
      NO_EMBED,
    );
    const details: string[] = [];
    let n = 0;
    const sup = createTaskSupervisor({
      connect: () => Promise.resolve(db),
      spawn: async () => {
        n += 1;
        return spawnOfShape(n === 1 ? WorkerShapes.changedSomething : WorkerShapes.readOnly);
      },
      onState: (state, detail) => {
        if (state === TaskState.held) details.push(detail);
      },
      maxAttemptsPerTask: 2,
    });
    sup.start();

    await until(() => sup.state() === TaskState.held);
    expect(details[0]).toContain('still servable after');
    expect(details[0]).toContain('slow but moving');
    expect(details[0]).toContain('earlier attempts did work');
    expect(details[0]).not.toContain('no attempt on this task');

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
  it('has no timer in either lane — the two selects are the whole supervision model', () => {
    for (const file of ['task-supervisor.ts', 'triage-supervisor.ts']) {
      const src = readFileSync(new URL(file, import.meta.url), 'utf8');
      // Only the prose explaining the removal may name them; code lines may not.
      const code = src
        .split('\n')
        .filter(line => !/^\s*(\*|\/\/|\/\*)/.test(line))
        .join('\n');
      expect(code, `${file} must not schedule anything`).not.toMatch(
        /setInterval|setTimeout|recheckMs/,
      );
      // And both writers of the one reactive variable must still be there.
      expect(code, `${file} must keep its LIVE SELECT`).toContain('watchTables(');
    }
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
    const blocked = await insertTask(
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
    return { spawn, release: () => release() };
  }

  it('signals the worker when its task completes into validating, without waiting for the exit', async () => {
    const task = await insertTask(
      db,
      { title: 'finished but still running', summary: 'f' },
      NO_EMBED,
    );
    const worker = lingerer('validating');
    const stops: Array<{ id: string; state: string }> = [];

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

  it('stops claiming to work a task the Tasks tab cannot even show', async () => {
    // A `done` task is not in `listActiveTasks` at all — LIVE_STATES excludes it — so a lane still
    // painting "task worker on <id>" names a row no other panel can display. That contradiction is
    // what was reported; the lane must say what it is actually waiting for.
    await insertTask(db, { title: 'finished and gone from the tab', summary: 'g' }, NO_EMBED);
    const worker = lingerer('validating');
    const lines: string[] = [];

    const sup = createTaskSupervisor({
      connect: () => Promise.resolve(db),
      spawn: worker.spawn,
      stopWorker: () => undefined,
      onState: (_state, detail) => lines.push(detail),
    });
    sup.start();

    await until(() => lines.some(l => l.includes('finishing up')));
    const said = lines[lines.length - 1];
    expect(said).toContain('the task is "validating" now');
    expect(said).toContain('waiting for it to exit');
    // The lane is still `working`: a process IS still running. Only the wording changed.
    expect(sup.state()).toBe(TaskState.working);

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
    }) as Surreal;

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
