// oxlint-disable typescript/require-await -- see below
// A test double that stands in for an async port is `async` because the PORT is — `spawn`,
// `judge`, `taskState`, `query` all return promises — not because it has anything to await. The
// rule reads the body and cannot see the contract; a forgotten await is still caught by
// `no-floating-promises`, which stays on.
import { describe, expect, it } from 'vitest';
import { createValidateSupervisor, ValidateSpawn, ValidateState } from './validate-supervisor.ts';

/** Let every queued pass run. `stop()` is NOT a drain — by design it stops the lane spawning
 *  anything more — so a test that wants the queue served waits for the event loop instead. */
async function settle(ms = 0): Promise<void> {
  for (let i = 0; i < 8; i++) await new Promise(r => setTimeout(r, ms));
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
      taskState: async id => (id === 'task:reopened' ? 'in_progress' : 'validating'),
      onState: (_state, detail) => states.push(detail),
    });
    sup.start();
    sup.enqueue('task:reopened');
    sup.enqueue('task:real');
    await settle();
    // The reopened one is dropped and said out loud; the queue moves on to the one that IS waiting.
    expect(seen).toEqual(['task:real']);
    expect(states.some(d => d.includes('task:reopened') && d.includes('"in_progress"'))).toBe(true);
    await sup.stop();
  });

  it('never runs two validate workers at once — the second waits for the first to return', async () => {
    const first = deferred();
    const running: string[] = [];
    const sup = createValidateSupervisor({
      spawn: async (id, started) => {
        started?.();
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

  it('says once that it cannot run, not once per queued task, and announces no worker', async () => {
    // OBSERVED 2026-10-19: every profile capped or signed out, 14 queued ids, and every 5 minutes
    // the log got `validate worker on <id>` plus the same cap line for each of them.
    const seen: string[] = [];
    const lines: string[] = [];
    const sup = createValidateSupervisor({
      spawn: async id => {
        seen.push(id);
        return ValidateSpawn.skipped;
      },
      skipReason: () => 'OC is capped until Tue 02:00',
      onState: (_state, detail) => lines.push(detail),
      backlog: async () => ['task:a', 'task:b', 'task:c', 'task:d'],
    });
    sup.start();
    await settle();
    sup.wake();
    await settle();
    expect(seen).toEqual(['task:a']);
    expect(lines.filter(d => d === 'OC is capped until Tue 02:00')).toHaveLength(1);
    expect(lines.filter(d => d.startsWith('validate worker on'))).toEqual([]);
    expect(sup.pending()).toBe(4);
    // Fixed and retried: the lane goes again, and still only for as long as it cannot run.
    sup.retry();
    await settle();
    expect(seen).toEqual(['task:a', 'task:a']);
    expect(lines.filter(d => d.startsWith('validate worker on'))).toEqual([]);
    await sup.stop();
  });

  it('announces the worker once it has actually started', async () => {
    const lines: string[] = [];
    const sup = createValidateSupervisor({
      spawn: async (_id, started) => {
        started?.();
        return ValidateSpawn.worked;
      },
      onState: (_state, detail) => lines.push(detail),
    });
    sup.start();
    sup.enqueue('task:a');
    await settle();
    expect(lines).toContain('validate worker on task:a');
    await sup.stop();
  });

  it('does not block the queue behind a task it cannot validate — it waits on THAT one', async () => {
    // THE CAP IS GONE (user ruling, 2026-09-20). The id used to be DROPPED after three attempts,
    // because a poisoned id at the head of a FIFO queue blocked every validation behind it. It is
    // kept now, and the queue is not blocked either: an id that could not be run is SKIPPED, so
    // whatever came after it is validated while it waits.
    const seen: string[] = [];
    const sup = createValidateSupervisor({
      spawn: async id => {
        seen.push(id);
        return id === 'task:stuck' ? ValidateSpawn.skipped : ValidateSpawn.worked;
      },
    });
    sup.start();
    sup.enqueue('task:stuck');
    await settle();
    expect(seen).toEqual(['task:stuck']);

    sup.enqueue('task:behind-it');
    await settle();
    expect(seen).toEqual(['task:stuck', 'task:behind-it']);
    // And the one that could not be validated is still there, waiting — not given up on.
    expect(sup.pending()).toBe(1);
    await sup.stop();
  });

  it('drops a task there is nothing to re-check — no validator runs for it, and the drain moves on', async () => {
    // THE NO-EVIDENCE GATE (improvement #2): the host read the task before spawning anything and
    // answered "nothing to verify" — no work done, no checks claimed — landing it done itself. So
    // `unneeded` is an ANSWER, like `worked`: the id leaves the queue and the lane never spends a
    // worker on it (a validator over such a task files nothing: 0 tokens in 1 turn, 2026-09-23).
    // The contrast with `skipped` above is the whole rule: skipped KEEPS the id and no worker even
    // exists to run it; unneeded DROPS the id because nothing could be checked in the first place.
    const seen: string[] = [];
    const lines: string[] = [];
    const sup = createValidateSupervisor({
      spawn: async id => {
        seen.push(id);
        return ValidateSpawn.unneeded;
      },
      onState: (_state, detail) => lines.push(detail),
    });
    sup.start();
    sup.enqueue('task:empty');
    sup.enqueue('task:real');
    await settle();
    // The host's `spawn` hook runs (that is where the evidence gate answers), and the answer it
    // brings back — `unneeded` — DROPS the id there and then, unlike `skipped`: nothing is held,
    // no model worker ever touched the task, and the drain moves straight on.
    expect(seen).toEqual(['task:empty', 'task:real']);
    expect(sup.pending()).toBe(0);
    expect(lines.some(d => d.includes('task:empty') && d.includes('nothing to re-check'))).toBe(true);
    await sup.stop();
  });

  it('never hands a needed-no-worker task back to the queue — a wake and a backlog cannot re-run it', async () => {
    const seen: string[] = [];
    const sup = createValidateSupervisor({
      spawn: async id => {
        seen.push(id);
        return ValidateSpawn.unneeded;
      },
      backlog: async () => (seen.includes('task:empty') ? [] : ['task:empty']),
    });
    sup.start();
    await settle();
    // It IS still `validating` nowhere now: the host landed it done, so the backlog has nothing to
    // find. But even a backlog that lied must not make the lane spawn for it a second time.
    sup.wake();
    await settle();
    expect(seen).toEqual(['task:empty']);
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
      backlog: async () => (seen.includes('task:before') ? [] : ['task:before']),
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

  it('does not spin on a task the backlog keeps offering and no worker can validate', async () => {
    // A row this lane could not validate is STILL `validating`, so the query keeps returning it.
    // The cap used to stop the respawn loop by giving up; the wait stops it without giving up —
    // one attempt, then a flat wait, and the id stays in the queue the whole time.
    const seen: string[] = [];
    const sup = createValidateSupervisor({
      spawn: async id => {
        seen.push(id);
        return ValidateSpawn.skipped;
      },
      backlog: async () => ['task:stuck'],
    });
    sup.start();
    await settle();
    expect(seen).toEqual(['task:stuck']);

    // Every wake the lane gets while the wait is on costs nothing: it looks and goes back to
    // waiting. Only `retry()` — a human saying "I fixed it, look now" — buys another attempt.
    for (let i = 0; i < 5; i++) {
      sup.wake();
      await settle(50);
    }
    expect(seen).toEqual(['task:stuck']);
    sup.retry();
    await settle();
    expect(seen).toEqual(['task:stuck', 'task:stuck']);
    expect(sup.pending()).toBe(1);
    await sup.stop();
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

describe('a validate run that ends without a verdict', () => {
  it('keeps the id with a reason when the row is still `validating`', async () => {
    const lines: string[] = [];
    let runs = 0;
    const sup = createValidateSupervisor({
      spawn: async (_id, started) => {
        started?.();
        runs++;
        return ValidateSpawn.worked;
      },
      taskState: async () => 'validating',
      onState: (_s, detail) => lines.push(detail),
    });
    sup.start();
    sup.enqueue('task:a');
    await settle();
    expect(runs).toBe(1);
    expect(sup.pending()).toBe(1);
    expect(lines.some(l => l.includes('task:a ended without a verdict'))).toBe(true);
    await sup.stop();
  });

  it('drops the id once the run moved the row', async () => {
    let state = 'validating';
    const sup = createValidateSupervisor({
      spawn: async () => {
        state = 'done';
        return ValidateSpawn.worked;
      },
      taskState: async () => state,
    });
    sup.start();
    sup.enqueue('task:a');
    await settle();
    expect(sup.pending()).toBe(0);
    await sup.stop();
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

  // USER RULING, 2026-09-21: the process dies at once and in silence, on every task. The stop used
  // to repaint the lane with `finishing up on <id>`, which is a line the board got once per
  // validated task for the ordinary end of a validator. The lane goes on saying what it is holding.
  it('stops the validator without saying anything about it', async () => {
    const running = deferred();
    const lines: string[] = [];
    let state = 'validating';
    const sup = createValidateSupervisor({
      spawn: async (_id, started) => {
        started?.();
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
    const before = lines.length;
    await sup.enforceClaim();
    expect(sup.state()).toBe(ValidateState.working);
    expect(lines).toHaveLength(before);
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

// USER REPORT, 2026-09-25: switching the board's folder must not stop or hold up work running in
// the folder being left. The switch stops this lane and re-points `taskState` at the new tracker.
describe('a folder switch leaves the running validator alone', () => {
  it('returns from `stop` without waiting for the running validator to exit', async () => {
    const running = deferred();
    let exited = false;
    const sup = createValidateSupervisor({
      spawn: async () => {
        await running.promise;
        exited = true;
        return ValidateSpawn.worked;
      },
    });
    sup.start();
    sup.enqueue('task:a');
    await settle();
    await sup.stop();
    expect(exited).toBe(false);
    expect(sup.state()).toBe(ValidateState.stopped);
    running.resolve();
    await settle();
  });

  it('does not signal the old folder validator once the new tracker says its task is gone', async () => {
    const running = deferred();
    const stopped: string[] = [];
    let tracker = 'folder-a';
    const sup = createValidateSupervisor({
      spawn: async () => {
        await running.promise;
        return ValidateSpawn.worked;
      },
      taskState: async () => (tracker === 'folder-a' ? 'validating' : 'gone'),
      stopWorker: id => stopped.push(id),
    });
    sup.start();
    sup.enqueue('task:a');
    await settle();
    await sup.stop();
    tracker = 'folder-b';
    sup.start();
    await settle();
    await sup.enforceClaim();
    expect(stopped).toEqual([]);
    running.resolve();
    await settle();
    await sup.stop();
  });
});

describe('a task the host holds out is never served', () => {
  it('drops a held-out id without spawning and moves on to the next', async () => {
    // MEASURED 2026-09-26 on task:aaajausn95c0kcauaa2e: the judge ruled `stop` ~100 times, the park
    // wrote nothing each time, and this lane re-served the task seconds later. A stop the host
    // could not park is held out here instead, so the ruling still ends the loop.
    const seen: string[] = [];
    const states: string[] = [];
    const sup = createValidateSupervisor({
      spawn: async id => {
        seen.push(id);
        return ValidateSpawn.worked;
      },
      heldOut: id => id === 'task:stopped',
      onState: (_state, detail) => states.push(detail),
    });
    sup.start();
    sup.enqueue('task:stopped');
    sup.enqueue('task:real');
    await settle();
    expect(seen).toEqual(['task:real']);
    expect(states.some(d => d.includes('task:stopped') && d.includes('held out'))).toBe(true);
    await sup.stop();
  });

  it('does not take a held-out id back from the backlog — the lane goes idle instead of spinning', async () => {
    let reads = 0;
    const seen: string[] = [];
    const sup = createValidateSupervisor({
      spawn: async id => {
        seen.push(id);
        return ValidateSpawn.worked;
      },
      backlog: async () => {
        reads++;
        return ['task:stopped'];
      },
      heldOut: id => id === 'task:stopped',
    });
    sup.start();
    await settle();
    expect(seen).toEqual([]);
    expect(sup.state()).toBe(ValidateState.idle);
    expect(reads).toBeLessThan(5);
    await sup.stop();
  });
});

describe('a validate run the server failed is retried after a wait', () => {
  it('keeps the id, waits out the retry, then runs it again', async () => {
    const at: number[] = [];
    const sup = createValidateSupervisor({
      spawn: async () => {
        at.push(Date.now());
        return at.length === 1 ? ValidateSpawn.crashed : ValidateSpawn.worked;
      },
      serverErrorWaitMs: { retry: 200, pause: 5_000 },
    });
    sup.start();
    sup.enqueue('task:a');
    await settle();
    expect(at).toHaveLength(1);
    expect(sup.pending()).toBe(1);
    await new Promise(r => setTimeout(r, 300));
    await settle();
    expect(at).toHaveLength(2);
    expect(at[1] - at[0]).toBeGreaterThanOrEqual(200);
    expect(sup.pending()).toBe(0);
    await sup.stop();
  });

  it('waits the longer pause when the server is down', async () => {
    const at: number[] = [];
    const sup = createValidateSupervisor({
      spawn: async () => {
        at.push(Date.now());
        return at.length === 1 ? ValidateSpawn.serverDown : ValidateSpawn.worked;
      },
      serverErrorWaitMs: { retry: 10, pause: 300 },
    });
    sup.start();
    sup.enqueue('task:a');
    await new Promise(r => setTimeout(r, 100));
    await settle();
    expect(at).toHaveLength(1);
    await new Promise(r => setTimeout(r, 300));
    await settle();
    expect(at).toHaveLength(2);
    await sup.stop();
  });
});
