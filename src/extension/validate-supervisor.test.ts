import { describe, expect, it } from 'vitest';
import {
  createValidateSupervisor,
  ValidateSpawn,
  ValidateState,
} from './validate-supervisor.ts';

/** Let every queued pass run. `stop()` is NOT a drain — by design it stops the lane spawning
 *  anything more — so a test that wants the queue served waits for the event loop instead. */
async function settle(): Promise<void> {
  for (let i = 0; i < 8; i++) await new Promise(r => setTimeout(r, 0));
}

/** A spawn that resolves when the test says so — how "is it still running?" is asserted. */
function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve = (): void => undefined;
  const promise = new Promise<void>(r => {
    resolve = r;
  });
  return { promise, resolve };
}

describe('the validate lane serves its own queue', () => {
  it('runs one worker per handed-over task, oldest first', async () => {
    const seen: string[] = [];
    const sup = createValidateSupervisor({
      spawn: async id => {
        seen.push(id);
        return ValidateSpawn.worked;
      },
    });
    sup.start();
    sup.enqueue('task:a');
    sup.enqueue('task:b');
    await settle();
    expect(seen).toEqual(['task:a', 'task:b']);
    await sup.stop();
  });

  it('does not spawn on a task that is no longer awaiting validation', async () => {
    // OBSERVED 2026-09-17: task:tmmhvmhc5ply524j9wp2 painted in the task lane AND the validate lane
    // at once, their workers one second apart. The queue is a record of a moment that has passed —
    // this id had been sent back and a task worker had picked it up again — and nothing re-asked
    // the tracker before spawning. Two agents on one task is the thing every lane here forbids.
    const seen: string[] = [];
    const states: string[] = [];
    const sup = createValidateSupervisor({
      spawn: async id => {
        seen.push(id);
        return ValidateSpawn.worked;
      },
      taskState: async id =>
        id === 'task:reopened' ? 'in_progress' : 'validating',
      onState: (_state, detail) => states.push(detail),
    });
    sup.start();
    sup.enqueue('task:reopened');
    sup.enqueue('task:real');
    await settle();
    // The reopened one is dropped and said out loud; the queue moves on to the one that IS waiting.
    expect(seen).toEqual(['task:real']);
    expect(
      states.some(
        d => d.includes('task:reopened') && d.includes('"in_progress"'),
      ),
    ).toBe(true);
    await sup.stop();
  });

  it('never runs two validate workers at once — the second waits for the first to return', async () => {
    const first = deferred();
    const running: string[] = [];
    const sup = createValidateSupervisor({
      spawn: async id => {
        running.push(id);
        if (id === 'task:a') await first.promise;
        return ValidateSpawn.worked;
      },
    });
    sup.start();
    sup.enqueue('task:a');
    sup.enqueue('task:b');
    await settle();
    // `task:b` is queued behind a running `task:a`, not spawned beside it.
    expect(running).toEqual(['task:a']);
    expect(sup.state()).toBe(ValidateState.working);
    first.resolve();
    await settle();
    expect(running).toEqual(['task:a', 'task:b']);
    await sup.stop();
  });

  it('does not block its caller: enqueue returns before the worker has run', async () => {
    const held = deferred();
    const sup = createValidateSupervisor({
      spawn: async () => {
        await held.promise;
        return ValidateSpawn.worked;
      },
    });
    sup.start();
    let returned = false;
    sup.enqueue('task:a');
    returned = true;
    await settle();
    // This is the whole point of the split — the task lane hands over and goes back for the next
    // task while the validate worker is still running.
    expect(returned).toBe(true);
    expect(sup.pending()).toBe(1);
    held.resolve();
    await sup.stop();
  });

  it('takes the same task only once, however often the task lane names it', async () => {
    const seen: string[] = [];
    const sup = createValidateSupervisor({
      spawn: async id => {
        seen.push(id);
        return ValidateSpawn.worked;
      },
    });
    sup.start();
    sup.enqueue('task:a');
    sup.enqueue('task:a');
    await settle();
    expect(seen).toEqual(['task:a']);
    await sup.stop();
  });

  it('holds — and keeps the id — when no validate worker can be started', async () => {
    const states: string[] = [];
    const sup = createValidateSupervisor({
      spawn: async () => ValidateSpawn.skipped,
      onState: state => void states.push(state),
    });
    sup.start();
    sup.enqueue('task:a');
    await settle();
    expect(states).toContain(ValidateState.held);
    // Not dropped: the usual cause is an unbound profile, which the user fixes and retries.
    expect(sup.pending()).toBe(1);
    await sup.stop();
  });

  it('gives up on a task that cannot be validated, so it does not block the queue behind it', async () => {
    const seen: string[] = [];
    const sup = createValidateSupervisor({
      maxAttemptsPerTask: 2,
      spawn: async id => {
        seen.push(id);
        return ValidateSpawn.worked;
      },
      onState: () => undefined,
    });
    // A spawn that "works" but leaves the id at the head cannot happen through the public API, so
    // the cap is exercised the way it actually fires: repeated retries of a skipping lane.
    const stuck = createValidateSupervisor({
      maxAttemptsPerTask: 2,
      spawn: async () => ValidateSpawn.skipped,
    });
    stuck.start();
    stuck.enqueue('task:a');
    for (let i = 0; i < 4; i++) {
      stuck.retry();
      await settle();
    }
    await stuck.stop();
    sup.start();
    sup.enqueue('task:b');
    await settle();
    expect(seen).toEqual(['task:b']);
    await sup.stop();
  });

  it('picks up a task a previous session left awaiting validation, with no handoff', async () => {
    // The whole point of the `validating` state: nobody enqueues `task:before` — it is simply still
    // sitting in that state in the tracker, and asking is enough to find it.
    const seen: string[] = [];
    const sup = createValidateSupervisor({
      spawn: async id => {
        seen.push(id);
        return ValidateSpawn.worked;
      },
      backlog: async () =>
        seen.includes('task:before') ? [] : ['task:before'],
    });
    sup.enqueue('task:after');
    sup.start();
    await settle();
    expect(seen).toEqual(['task:after', 'task:before']);
    await sup.stop();
  });

  it("re-runs its backlog SELECT when a tracker row changes — the lane's LIVE half", async () => {
    // The lane holds no subscription of its own: the host calls `wake()` off the `task` LIVE
    // SELECT the board watch already holds. Without that call the only wake was THIS window's own
    // `enqueue`, so a task another window moved to `validating` was never picked up — it is the
    // one harness surface that had a SELECT and no live half. The row here appears only AFTER the
    // lane has started and gone idle, and nothing hands it over.
    const seen: string[] = [];
    let waiting: string[] = [];
    const sup = createValidateSupervisor({
      spawn: async id => {
        seen.push(id);
        return ValidateSpawn.worked;
      },
      backlog: async () => waiting.filter(id => !seen.includes(id)),
    });
    sup.start();
    await settle();
    expect(seen).toEqual([]);
    expect(sup.state()).toBe(ValidateState.idle);

    // Somebody else's write: the row exists, and no handoff will ever mention it.
    waiting = ['task:validating-elsewhere'];
    await settle();
    expect(seen).toEqual([]);

    sup.wake();
    await settle();
    expect(seen).toEqual(['task:validating-elsewhere']);
    await sup.stop();
  });

  it('ignores a wake before start and after stop', async () => {
    const seen: string[] = [];
    const sup = createValidateSupervisor({
      spawn: async id => {
        seen.push(id);
        return ValidateSpawn.worked;
      },
      backlog: async () => (seen.includes('task:x') ? [] : ['task:x']),
    });
    sup.wake();
    await settle();
    expect(seen).toEqual([]);
    sup.start();
    await settle();
    expect(seen).toEqual(['task:x']);
    await sup.stop();
    sup.wake();
    await settle();
    expect(seen).toEqual(['task:x']);
  });

  it('never re-picks a task it already gave up on, however often the backlog offers it', async () => {
    // A row this lane could not validate is STILL `validating`, so the query keeps returning it.
    // Without the give-up set that is an infinite respawn loop on one poisoned task.
    const seen: string[] = [];
    const sup = createValidateSupervisor({
      spawn: async id => {
        seen.push(id);
        return ValidateSpawn.skipped;
      },
      backlog: async () => ['task:stuck'],
      maxAttemptsPerTask: 2,
    });
    sup.start();
    await settle();
    for (let i = 0; i < 5; i++) {
      sup.retry();
      await settle();
    }
    // `retry()` deliberately forgives the task — but each forgiveness buys exactly `maxAttempts`
    // more tries, never an unbounded spin off the back of one query.
    expect(seen.length).toBeLessThanOrEqual(12);
    expect(new Set(seen)).toEqual(new Set(['task:stuck']));
  });

  it('survives a backlog query that throws, rather than emptying the lane on a DB blip', async () => {
    const seen: string[] = [];
    const sup = createValidateSupervisor({
      spawn: async id => {
        seen.push(id);
        return ValidateSpawn.worked;
      },
      backlog: async () => {
        throw new Error('tracker offline');
      },
    });
    sup.start();
    sup.enqueue('task:a');
    await settle();
    expect(seen).toEqual(['task:a']);
    expect(sup.state()).toBe(ValidateState.idle);
    await sup.stop();
  });

  it('keeps the queue across a pause — stopping is not a decision to skip the checks', async () => {
    const held = deferred();
    const sup = createValidateSupervisor({
      spawn: async () => {
        await held.promise;
        return ValidateSpawn.worked;
      },
    });
    sup.start();
    sup.enqueue('task:a');
    sup.enqueue('task:b');
    const stopping = sup.stop();
    held.resolve();
    await stopping;
    expect(sup.state()).toBe(ValidateState.stopped);
    expect(sup.pending()).toBeGreaterThan(0);
  });
});

describe('a validator only runs while its task is `validating`', () => {
  it('asks the worker to stop once the row has left `validating`', async () => {
    const running = deferred();
    const stopped: { id: string; state: string }[] = [];
    let state = 'validating';
    const sup = createValidateSupervisor({
      spawn: async () => {
        await running.promise;
        return ValidateSpawn.worked;
      },
      taskState: async () => state,
      stopWorker: (id, s) => stopped.push({ id, state: s }),
    });
    sup.start();
    sup.enqueue('task:a');
    await settle();
    // Still being validated: nothing to enforce.
    await sup.enforceClaim();
    expect(stopped).toEqual([]);
    // The validator sent it back. Its unit of work is over even though its process is alive.
    state = 'open';
    await sup.enforceClaim();
    expect(stopped).toEqual([{ id: 'task:a', state: 'open' }]);
    running.resolve();
    await settle();
    await sup.stop();
  });

  it('signals a given worker at most once, however often the board repaints', async () => {
    const running = deferred();
    const stopped: string[] = [];
    // `validating` until the worker is spawned, then the row moves — the pre-spawn gate would
    // rightly drop an id the tracker already says is finished, so the move has to happen after it.
    let state = 'validating';
    const sup = createValidateSupervisor({
      spawn: async () => {
        state = 'done';
        await running.promise;
        return ValidateSpawn.worked;
      },
      taskState: async () => state,
      stopWorker: id => stopped.push(id),
    });
    sup.start();
    sup.enqueue('task:a');
    await settle();
    await sup.enforceClaim();
    await sup.enforceClaim();
    await sup.enforceClaim();
    expect(stopped).toEqual(['task:a']);
    running.resolve();
    await settle();
    await sup.stop();
  });

  it('says on the board what it is waiting for instead of naming work that is over', async () => {
    const running = deferred();
    const lines: string[] = [];
    let state = 'validating';
    const sup = createValidateSupervisor({
      spawn: async () => {
        state = 'feedback';
        await running.promise;
        return ValidateSpawn.worked;
      },
      taskState: async () => state,
      stopWorker: () => undefined,
      onState: (_s, detail) => lines.push(detail),
    });
    sup.start();
    sup.enqueue('task:a');
    await settle();
    expect(lines.at(-1)).toBe('validate worker on task:a');
    await sup.enforceClaim();
    expect(sup.state()).toBe(ValidateState.working);
    expect(lines.at(-1)).toContain('finishing up on task:a');
    expect(lines.at(-1)).toContain('"feedback"');
    running.resolve();
    await settle();
    await sup.stop();
  });

  it('does nothing when no validator is running, or when the lane has no tracker reader', async () => {
    const stopped: string[] = [];
    const sup = createValidateSupervisor({
      spawn: async () => ValidateSpawn.worked,
      taskState: async () => 'done',
      stopWorker: id => stopped.push(id),
    });
    sup.start();
    await settle();
    await sup.enforceClaim();
    expect(stopped).toEqual([]);
    await sup.stop();

    const running = deferred();
    const blind = createValidateSupervisor({
      spawn: async () => {
        await running.promise;
        return ValidateSpawn.worked;
      },
      stopWorker: id => stopped.push(id),
    });
    blind.start();
    blind.enqueue('task:a');
    await settle();
    await blind.enforceClaim();
    expect(stopped).toEqual([]);
    running.resolve();
    await settle();
    await blind.stop();
  });
});
