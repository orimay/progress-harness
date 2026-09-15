import type { Surreal } from 'surrealdb';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createMemDb } from '../tracker/db/engine.ts';
import { insertMessage, listUnprocessedMessages, markMessageProcessed } from '../tracker/db/messages.ts';
import { createTriageSupervisor, TriageSpawn, TriageState } from './triage-supervisor.ts';

/**
 * What these cases pin is the behaviour the user asked for and the button model could not give:
 * triage runs BECAUSE a message is waiting. Both halves are exercised against a real store — the
 * backlog SELECT (messages that existed before the supervisor started) and the LIVE SELECT (a
 * message written afterwards, by someone else on the same connection) — and every case also
 * watches the one-at-a-time invariant, because a supervisor that spawns correctly but twice is the
 * same bug in a different costume.
 *
 * `recheckMs` is set far beyond any case's runtime on purpose: with the safety tick effectively
 * disabled, a spawn can only have come from the SELECT at start or from the live subscription, so
 * a passing case cannot be a poll in disguise.
 */

const NEVER_TICK_MS = 600_000;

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
  ({ db } = await createMemDb(`harness-triage-sup_${Date.now()}`));
});

afterEach(async () => {
  await db.close();
});

/** A spawn stand-in that records what it was handed and how many ran at once. */
function recorder(opts: { work?: boolean; delayMs?: number } = {}) {
  const seen: string[] = [];
  let inFlight = 0;
  let maxInFlight = 0;
  const spawn = async (message: { id: unknown }): Promise<TriageSpawn> => {
    inFlight += 1;
    maxInFlight = Math.max(maxInFlight, inFlight);
    seen.push(String(message.id));
    try {
      await settle(opts.delayMs ?? 60);
      // A real triage worker marks its one message processed through the tracker; do the same, or
      // the queue never shrinks and the supervisor would rightly keep offering the same row.
      if (opts.work !== false) await markMessageProcessed(db, message.id as never);
      return TriageSpawn.worked;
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

describe('triage supervisor — spawned by a waiting message, not by a button', () => {
  it('drains a backlog that existed before it started (the SELECT half), one worker per message', async () => {
    const first = await insertMessage(db, 'first waiting message');
    const second = await insertMessage(db, 'second waiting message');
    const rec = recorder();

    const sup = createTriageSupervisor({
      connect: () => Promise.resolve(db),
      spawn: rec.spawn,
      recheckMs: NEVER_TICK_MS,
    });
    sup.start();

    await until(() => rec.seen.length === 2);
    // Oldest first, each exactly once: one message per worker.
    expect(rec.seen).toEqual([String(first.id), String(second.id)]);
    expect(rec.maxInFlight).toBe(1);
    await until(() => sup.state() === TriageState.idle);
    expect(sup.state()).toBe(TriageState.idle);
    expect(await listUnprocessedMessages(db)).toEqual([]);

    await sup.stop();
  });

  it('spawns on an arrival with no button and no tick (the LIVE SELECT half)', async () => {
    const rec = recorder();
    const sup = createTriageSupervisor({
      connect: () => Promise.resolve(db),
      spawn: rec.spawn,
      recheckMs: NEVER_TICK_MS,
    });
    sup.start();
    await until(() => sup.state() === TriageState.idle);
    expect(rec.seen).toEqual([]);

    // Written by "somebody else" on the tracker — nothing calls the supervisor.
    const arrived = await insertMessage(db, 'a message that arrived later');

    await until(() => rec.seen.length === 1);
    expect(rec.seen).toEqual([String(arrived.id)]);
    expect(rec.maxInFlight).toBe(1);

    await sup.stop();
  });

  it('never runs two triage workers at once, however many messages land mid-run', async () => {
    await insertMessage(db, 'the one already waiting');
    const rec = recorder({ delayMs: 250 });
    const sup = createTriageSupervisor({
      connect: () => Promise.resolve(db),
      spawn: rec.spawn,
      recheckMs: NEVER_TICK_MS,
    });
    sup.start();

    await until(() => rec.seen.length === 1);
    expect(sup.state()).toBe(TriageState.working);
    // Three arrivals while a worker is in flight: each fires the live subscription.
    await insertMessage(db, 'arrival A');
    await insertMessage(db, 'arrival B');
    await insertMessage(db, 'arrival C');

    await until(() => rec.seen.length === 4, 8_000);
    expect(rec.seen).toHaveLength(4);
    expect(new Set(rec.seen).size).toBe(4);
    expect(rec.maxInFlight).toBe(1);

    await sup.stop();
  });

  it('gives up on a message no worker processes instead of respawning forever', async () => {
    await insertMessage(db, 'a message nobody manages to process');
    const rec = recorder({ work: false, delayMs: 10 });
    const sup = createTriageSupervisor({
      connect: () => Promise.resolve(db),
      spawn: rec.spawn,
      recheckMs: NEVER_TICK_MS,
      maxAttemptsPerMessage: 2,
    });
    sup.start();

    await until(() => sup.state() === TriageState.held);
    expect(rec.seen).toHaveLength(2);
    await settle(300);
    expect(rec.seen).toHaveLength(2);

    await sup.stop();
  });

  it('holds (rather than spins) when no worker can be started at all', async () => {
    await insertMessage(db, 'waiting while the lane is unconfigured');
    let calls = 0;
    const sup = createTriageSupervisor({
      connect: () => Promise.resolve(db),
      spawn: () => {
        calls += 1;
        return Promise.resolve(TriageSpawn.skipped);
      },
      recheckMs: NEVER_TICK_MS,
    });
    sup.start();

    await until(() => sup.state() === TriageState.held);
    await settle(300);
    expect(calls).toBe(1);

    await sup.stop();
  });

  it('looks again after `retry`, so fixing the configuration does not need a reload', async () => {
    await insertMessage(db, 'held until the lane is fixed');
    let workable = false;
    const seen: string[] = [];
    const sup = createTriageSupervisor({
      connect: () => Promise.resolve(db),
      spawn: async (message) => {
        seen.push(String(message.id));
        if (!workable) return TriageSpawn.skipped;
        await markMessageProcessed(db, message.id as never);
        return TriageSpawn.worked;
      },
      recheckMs: NEVER_TICK_MS,
    });
    sup.start();
    await until(() => sup.state() === TriageState.held);
    expect(seen).toHaveLength(1);

    workable = true;
    sup.retry();
    await until(() => sup.state() === TriageState.idle);
    expect(seen).toHaveLength(2);
    expect(await listUnprocessedMessages(db)).toEqual([]);

    await sup.stop();
  });

  it('stops spawning once stopped', async () => {
    const rec = recorder();
    const sup = createTriageSupervisor({
      connect: () => Promise.resolve(db),
      spawn: rec.spawn,
      recheckMs: NEVER_TICK_MS,
    });
    sup.start();
    await until(() => sup.state() === TriageState.idle);
    await sup.stop();

    await insertMessage(db, 'arrived after the stop');
    await settle(500);
    expect(rec.seen).toEqual([]);
    expect(sup.state()).toBe(TriageState.stopped);
  });
});
