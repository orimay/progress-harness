import type { Surreal } from 'surrealdb';
import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createMemDb } from '../tracker/db/engine.ts';
import { insertTask, nextLeaf, updateTaskFields } from '../tracker/db/tasks.ts';
import { createTaskSupervisor, TaskSpawn, TaskState } from './task-supervisor.ts';

/**
 * What these cases pin is the behaviour the user asked for and the button model could not give: a
 * task worker runs BECAUSE a servable task exists. Both halves are exercised against a real store
 * — the backlog SELECT (tasks that existed before the supervisor started) and the LIVE SELECT (a
 * task created, or UNBLOCKED, afterwards by someone else on the same connection) — and every case
 * also watches the one-at-a-time invariant, because a supervisor that spawns correctly but twice
 * is the same bug in a different costume.
 *
 * "Servable" is not re-defined here either: the last case asserts the supervisor offers exactly
 * what `nextLeaf` — the tracker's own next-task walk, the one the guide step protocol runs — would
 * serve, so a task that is checked out, blocked or parked on an unanswered question is never
 * handed to a worker.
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
    const blocker = await insertTask(
      db,
      { title: 'the blocker', summary: 'blocker', state: 'in_progress' },
      NO_EMBED,
    );
    const waiting = await insertTask(
      db,
      { title: 'waiting on the blocker', summary: 'waiting', blocked_by: [blocker.id] },
      NO_EMBED,
    );
    const rec = recorder();
    const sup = createTaskSupervisor({
      connect: () => Promise.resolve(db),
      spawn: rec.spawn,
    });
    sup.start();
    await until(() => sup.state() === TaskState.idle);
    // Nothing servable: the only open task is blocked, and the blocker itself is checked out.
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

  it('gives up on a task no worker moves instead of respawning on it forever', async () => {
    await insertTask(db, { title: 'a task nobody manages to finish', summary: 'stuck' }, NO_EMBED);
    const rec = recorder({ work: false, delayMs: 10 });
    const sup = createTaskSupervisor({
      connect: () => Promise.resolve(db),
      spawn: rec.spawn,
      maxAttemptsPerTask: 2,
    });
    sup.start();

    await until(() => sup.state() === TaskState.held);
    expect(rec.seen).toHaveLength(2);
    await settle(300);
    expect(rec.seen).toHaveLength(2);

    await sup.stop();
  });

  it('does NOT give up on a task that was served with other tasks in between (the observed hold)', async () => {
    // THE REGRESSION. Observed 2026-09-15 in the extension log:
    //   task supervisor: held — task:jt19978c7ddrw7ji82qk is still servable after 3 attempts
    // reached with TWO OTHER tasks served in between, on a lane whose workers were running fine.
    // The cap counted every offer of a task for the whole session, so a task that keeps coming
    // back (checked out by a worker, reopened later) eventually killed the lane even though the
    // lane was serving work the entire time — the board then painted "cannot start" on a full
    // backlog. Only a BACK-TO-BACK streak is a spin.
    const comesBack = await insertTask(
      db,
      { title: 'served, checked out, reopened', summary: 'comes back' },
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
          // A worker checked it out and returned without finishing: not servable for now.
          await updateTaskFields(db, task.id as never, { state: 'in_progress' }, NO_EMBED);
        } else {
          await updateTaskFields(db, task.id as never, { state: 'done' }, NO_EMBED);
          // ...and something reopens the first one, which is why it is offered again.
          await updateTaskFields(db, comesBack.id as never, { state: 'open' }, NO_EMBED);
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

  it('still gives up on a task offered back-to-back, and says how it gave up', async () => {
    await insertTask(db, { title: 'a task nobody manages to finish', summary: 'stuck' }, NO_EMBED);
    const rec = recorder({ work: false, delayMs: 10 });
    const details: string[] = [];
    const sup = createTaskSupervisor({
      connect: () => Promise.resolve(db),
      spawn: rec.spawn,
      onState: (state, detail) => {
        if (state === TaskState.held) details.push(detail);
      },
      maxAttemptsPerTask: 2,
    });
    sup.start();

    await until(() => sup.state() === TaskState.held);
    expect(rec.seen).toHaveLength(2);
    expect(details[0]).toContain('back-to-back');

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

  it('never offers a task the tracker itself would not serve (checked out, blocked, or question-parked)', async () => {
    // One of each unservable shape, and nothing else in the store.
    const checkedOut = await insertTask(
      db,
      { title: 'already checked out', summary: 'in progress', state: 'in_progress' },
      NO_EMBED,
    );
    await insertTask(
      db,
      { title: 'blocked on the checked-out one', summary: 'blocked', blocked_by: [checkedOut.id] },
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
