import type { Surreal } from 'surrealdb';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createMemDb } from '../tracker/db/engine.ts';
import {
  claimMessageForTriage,
  countTriagingMessages,
  insertMessage,
  listUnprocessedMessages,
  markMessageAddressed,
  markMessageProcessed,
  TRIAGE_LEASE_MS,
  TRIAGE_QUEUE_WHERE,
  approveFinding,
  parkFinding,
} from '../tracker/db/messages.ts';
import { insertTask } from '../tracker/db/tasks.ts';
import { createTriageSupervisor, TriageSpawn, TriageState } from './triage-supervisor.ts';
import { slow } from '../test-scale.ts';

/**
 * What these cases pin is the behaviour the user asked for and the button model could not give:
 * triage runs BECAUSE a message is waiting. Both halves are exercised against a real store — the
 * backlog SELECT (messages that existed before the supervisor started) and the LIVE SELECT (a
 * message written afterwards, by someone else on the same connection) — and every case also
 * watches the one-at-a-time invariant, because a supervisor that spawns correctly but twice is the
 * same bug in a different costume.
 *
 * There is no tick to disable any more (task e8psvvpneuj8kpyyx6bx): the supervisor holds no timer
 * at all, so a spawn can only have come from the plain SELECT at start or from the live
 * subscription — a passing case cannot be a poll in disguise, because there is nothing to poll.
 */

/** Live notifications arrive on the connection's own turn; give them a bounded moment to land. */
function settle(ms = 400): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

/** Poll a condition inside the test only — the code under test is never polled by this. */
async function until(cond: () => boolean, ms = slow(5_000)): Promise<void> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (cond()) return;
    await settle(25);
  }
  throw new Error(`until: condition still false after ${ms}ms`);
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
      if (opts.work !== false) await markMessageAddressed(db, message.id as never);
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

  it('comes back to a message no worker processes at a FLAT interval — and never gives up', async () => {
    // THE CAP IS GONE (user ruling, 2026-09-20: it decided nothing and only put sticks in the
    // wheels) AND THE BACKOFF THAT REPLACED IT WENT THE SAME WAY (2026-09-21: skipping more and
    // more time decides nothing either). What used to happen here: three attempts, then `held`
    // forever, with the message still in the queue and the board painting "all past the 3-attempt
    // cap" at a reader who was not there to press a button; then: the same message, later and
    // later, for ever. What happens now: the same steady interval however often it comes round.
    //
    // The other two lanes answer an empty-handed run by asking the judge, which writes the next
    // worker a handoff onto the TASK. A message has no task context to enrich, nothing to split
    // and nothing to freeze, so there is no ruling to ask for here — only the re-look.
    await insertMessage(db, 'a message nobody manages to process');
    const rec = recorder({ work: false, delayMs: 10 });
    const sup = createTriageSupervisor({
      connect: () => Promise.resolve(db),
      spawn: rec.spawn,
      retryWaitMs: 20,
    });
    sup.start();

    await until(() => rec.seen.length >= 5, 8_000);
    expect(rec.seen.length).toBeGreaterThanOrEqual(5);
    // Every attempt was on that same message, and the lane called itself waiting, never held.
    expect(new Set(rec.seen).size).toBe(1);
    expect(sup.state()).not.toBe(TriageState.held);

    await sup.stop();
  });

  it('rests BOTH stuck messages instead of alternating between them for ever', async () => {
    // Measured in the extension log on 2026-09-21: message:y9l4he… and message:4jx2ny… served in
    // turn every six seconds, all evening. The wait was recorded against whatever the selection
    // had just landed on rather than against the message the worker had actually been given, so
    // with two stuck messages each spawn overwrote the other one's wait and nothing ever rested.
    // One stuck message could never have shown it: there, the two ids are the same.
    await insertMessage(db, 'the first one nobody can process');
    await insertMessage(db, 'the second one nobody can process');
    const rec = recorder({ work: false, delayMs: 10 });
    const said: string[] = [];
    const sup = createTriageSupervisor({
      connect: () => Promise.resolve(db),
      spawn: rec.spawn,
      retryWaitMs: 60_000, // a minute: within this case, a rested message must not come round again
      onState: (_state, detail) => said.push(detail),
    });
    sup.start();

    await until(() => sup.state() === TriageState.supervised, 5_000);
    await settle(500);
    // Each was tried twice (the first come-back is served again at once) and then left
    // alone — not one extra worker between them.
    expect(rec.seen.length).toBe(4);
    expect(new Set(rec.seen).size).toBe(2);
    expect(said.at(-1)).toMatch(/c[oa]me back unprocessed/);

    await sup.stop();
  });

  it('rests the LANE when runs on different messages all come back unprocessed', async () => {
    // Measured on 2026-09-26, 13:00-15:00 UTC: a stale host gave every triage worker a dead guide
    // MCP server, so each died in its first turn. The rest was per MESSAGE only, so the lane walked
    // 37 stuck messages round and round — 1099 sessions in two hours, all billed to the work
    // account. Two different messages failing in a row say the failure is the lane's, not theirs:
    // the lane waits the same flat interval before its next spawn.
    for (let i = 0; i < 5; i += 1) await insertMessage(db, `stuck message ${i}`);
    const rec = recorder({ work: false, delayMs: 10 });
    const said: string[] = [];
    const sup = createTriageSupervisor({
      connect: () => Promise.resolve(db),
      spawn: rec.spawn,
      retryWaitMs: 60_000,
      onState: (_state, detail) => said.push(detail),
    });
    sup.start();

    await until(() => sup.state() === TriageState.supervised, 5_000);
    await settle(500);
    // Two messages, each served twice: the immediate re-serve does not count toward the streak.
    expect(rec.seen.length).toBe(4);
    expect(said.at(-1)).toContain('in a row');

    await sup.stop();
  });

  it('serves a message that arrived later rather than blocking behind one that is waiting', async () => {
    // A stuck head used to block the whole queue until it burned its attempts. It must not block
    // it while it waits either: the wait is on the MESSAGE, not on the lane.
    const stuck = await insertMessage(db, 'the one nobody can process');
    const processed: string[] = [];
    const sup = createTriageSupervisor({
      connect: () => Promise.resolve(db),
      spawn: async message => {
        const key = String(message.id);
        if (key === String(stuck.id)) return TriageSpawn.worked; // returns having done nothing
        await markMessageProcessed(db, message.id as never);
        processed.push(key);
        return TriageSpawn.worked;
      },
      retryWaitMs: 60_000, // a minute: this case must not be waiting it out
    });
    sup.start();

    await until(() => sup.state() === TriageState.supervised);
    const later = await insertMessage(db, 'a message behind the stuck one');

    await until(() => processed.includes(String(later.id)), 8_000);
    expect(processed).toEqual([String(later.id)]);

    await sup.stop();
  });

  it('serves a message again at once after its first come-back, then says it is retrying — never idle', async () => {
    // Reported 2026-10-05: "Triage lane — watching for work — 1 waiting", the message one minute
    // into its wait after coming back once. The user: pick it into work, do not wait on it; and a
    // lane with a message waiting is not watching for work.
    await insertMessage(db, 'a message nobody manages to process');
    const rec = recorder({ work: false, delayMs: 10 });
    const said: string[] = [];
    const sup = createTriageSupervisor({
      connect: () => Promise.resolve(db),
      spawn: rec.spawn,
      retryWaitMs: 60_000,
      onState: (_state, detail) => said.push(detail),
    });
    sup.start();

    await until(() => sup.state() === TriageState.supervised, 5_000);
    await settle(300);
    expect(rec.seen.length).toBe(2);
    expect(sup.state()).toBe(TriageState.supervised);
    expect(said.at(-1)).toContain('trying it again in 1m');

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
      spawn: async message => {
        seen.push(String(message.id));
        if (!workable) return TriageSpawn.skipped;
        await markMessageAddressed(db, message.id as never);
        return TriageSpawn.worked;
      },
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

describe('triage supervisor — a run ends when its last triage step lands', () => {
  it('stops the worker once its message leaves the queue, before the run exits by itself', async () => {
    const msg = await insertMessage(db, 'message the worker finishes');
    const stops: string[] = [];
    // The stop can land while markMessageAddressed is still awaiting its own write.
    let release: () => void = () => undefined;
    const released = new Promise<void>(resolve => {
      release = resolve;
    });
    const sup = createTriageSupervisor({
      connect: () => Promise.resolve(db),
      spawn: async message => {
        await markMessageAddressed(db, message.id);
        // The closing summary turn: the run would sit here until something stops it.
        await released;
        return TriageSpawn.worked;
      },
      stopWorker: message => {
        stops.push(String(message.id));
        release();
      },
    });
    sup.start();

    await until(() => stops.length > 0);
    expect(stops).toEqual([String(msg.id)]);
    await until(() => sup.state() === TriageState.idle);
    await sup.stop();
  });

  it('leaves the worker running while its message is still waiting (per-AC steps)', async () => {
    const msg = await insertMessage(db, 'message mid-triage');
    const stops: string[] = [];
    let release: () => void = () => undefined;
    const sup = createTriageSupervisor({
      connect: () => Promise.resolve(db),
      spawn: async () => {
        await new Promise<void>(resolve => {
          release = resolve;
        });
        return TriageSpawn.worked;
      },
      stopWorker: message => stops.push(String(message.id)),
    });
    sup.start();
    await until(() => sup.state() === TriageState.working);

    // A write on `message` that does not take the served one out of the queue.
    await insertMessage(db, 'a later arrival');
    await settle(500);
    expect(stops).toEqual([]);

    await markMessageProcessed(db, msg.id);
    await until(() => stops.length > 0);
    expect(stops).toEqual([String(msg.id)]);
    release();
    await sup.stop();
  });
});

describe('triage supervisor — "Being triaged" counts only a checkout a worker still holds', () => {
  it('drops the checkout a worker left on a message it ended without processing', async () => {
    const left = await insertMessage(db, 'a message its worker gave up on');
    let countDuringRun = -1;
    const sup = createTriageSupervisor({
      connect: () => Promise.resolve(db),
      spawn: async message => {
        await claimMessageForTriage(db, message.id, 'lane-under-test');
        countDuringRun = await countTriagingMessages(db);
        return TriageSpawn.worked; // returned WITHOUT marking it processed
      },
    });
    sup.start();

    // Unprocessed, it is served once more, then rests: the lane ends supervised, never idle.
    await until(() => sup.state() === TriageState.supervised && countDuringRun !== -1);
    expect(countDuringRun).toBe(1);
    expect(await countTriagingMessages(db)).toBe(0);
    const [row] = (await listUnprocessedMessages(db)).filter(m => String(m.id) === String(left.id));
    expect(row?.triage_started_at).toBeUndefined();

    await sup.stop();
  });

  it('does not count a checkout older than the lease', async () => {
    const stale = await insertMessage(db, 'checked out by a lane that died');
    const live = await insertMessage(db, 'checked out a moment ago');
    await db.query('UPDATE $id SET triage_lane = "dead", triage_started_at = $at', {
      id: stale.id,
      at: new Date(Date.now() - TRIAGE_LEASE_MS - 60_000),
    });
    await claimMessageForTriage(db, live.id, 'live-lane');

    expect(await countTriagingMessages(db)).toBe(1);
  });
});

/**
 * The task lane's lost wakeup (task ldus1mcnfsyr6cu0ac93), on this lane: a message whose event
 * lands while a pass is concluding "no unprocessed messages" was absorbed by the in-flight promise,
 * and with no later write the lane sat idle beside it.
 */
describe('triage supervisor — an event that lands mid-drain is not lost', () => {
  /** The read `listUnprocessedMessages` sends — `requeueUntaskedMessages` shares its prefix. */
  const QUEUE_QUERY = `SELECT * FROM message WHERE ${TRIAGE_QUEUE_WHERE} ORDER BY created_at ASC, id ASC`;

  it('serves a message that arrived while the lane was concluding the queue was empty', async () => {
    let armed = true;
    let arrived = '';
    const gated = new Proxy(db, {
      get(target, prop: string | symbol) {
        const value = Reflect.get(target, prop, target) as unknown;
        if (prop === 'query')
          return async (sql: string, ...rest: unknown[]) => {
            const result = await (value as (...a: unknown[]) => Promise<unknown>).call(
              target,
              sql,
              ...rest,
            );
            // The queue read already came back empty; the message lands before the pass sees it.
            if (armed && sql === QUEUE_QUERY) {
              armed = false;
              arrived = String((await insertMessage(db, 'arrived mid-pass')).id);
              await settle();
            }
            return result;
          };
        return typeof value === 'function' ? (value as () => unknown).bind(target) : value;
      },
    });
    const rec = recorder();
    const sup = createTriageSupervisor({
      connect: () => Promise.resolve(gated),
      spawn: rec.spawn,
    });
    sup.start();

    await until(() => rec.seen.length === 1);
    expect(rec.seen).toEqual([arrived]);
    expect(rec.maxInFlight).toBe(1);
    await sup.stop();
  });
});

describe('triage supervisor — a message whose tasks are done is addressed by the machine', () => {
  const NO_EMBED = { embedding: Array.from({ length: 384 }, () => 0) };

  async function addressedAt(id: unknown): Promise<unknown> {
    const [rows] = await db.query<[{ addressed_at?: unknown }[]]>('SELECT addressed_at FROM $id', { id });
    return rows?.[0]?.addressed_at;
  }

  async function untilAddressed(id: unknown): Promise<void> {
    for (let i = 0; i < 200 && (await addressedAt(id)) === undefined; i++) await settle(25);
  }

  it('on startup closes an old message whose work is all gone, with no worker', async () => {
    const msg = await insertMessage(db, 'triaged long ago, never confirmed');
    await markMessageProcessed(db, msg.id);
    const seen: string[] = [];
    const sup = createTriageSupervisor({
      connect: () => Promise.resolve(db),
      spawn: async m => {
        seen.push(String(m.id));
        return TriageSpawn.worked;
      },
    });
    sup.start();
    await until(() => sup.state() === TriageState.idle);
    await untilAddressed(msg.id);
    expect(await addressedAt(msg.id)).toBeDefined();
    expect(seen).toEqual([]);
    await sup.stop();
  });

  it('addresses the message the moment its last task is done, with no worker', async () => {
    const msg = await insertMessage(db, 'asks for one thing');
    await markMessageProcessed(db, msg.id);
    const task = await insertTask(db, { title: 'the one thing', summary: 'the one thing' }, NO_EMBED);
    await db.query('UPDATE $id SET messages = [$m]', { id: task.id, m: msg.id });
    const seen: string[] = [];
    const sup = createTriageSupervisor({
      connect: () => Promise.resolve(db),
      spawn: async m => {
        seen.push(String(m.id));
        return TriageSpawn.worked;
      },
    });
    sup.start();
    await until(() => sup.state() === TriageState.idle);
    await settle();
    expect(await addressedAt(msg.id)).toBeUndefined();

    await db.query("UPDATE $id SET state = 'done'", { id: task.id });
    await untilAddressed(msg.id);
    expect(await addressedAt(msg.id)).toBeDefined();
    expect(seen).toEqual([]);
    await sup.stop();
  });
});

describe('triage supervisor — a finding does not queue behind a running worker', () => {
  it('serves an approved finding beside a long head run, one finding at a time', async () => {
    const head = await insertMessage(db, 'user ask the long run holds');
    let release!: () => void;
    const held = new Promise<void>(resolve => (release = resolve));
    const headSeen: string[] = [];
    const rec = recorder({ delayMs: 150 });
    const sup = createTriageSupervisor({
      connect: () => Promise.resolve(db),
      spawn: async message => {
        headSeen.push(String(message.id));
        await held;
        await markMessageAddressed(db, message.id as never);
        return TriageSpawn.worked;
      },
      spawnFinding: rec.spawn,
    });
    sup.start();
    await until(() => headSeen.length === 1);

    const a = await parkFinding(db, 'finding A about the run', 'bug');
    const b = await parkFinding(db, 'finding B', 'bug');
    await approveFinding(db, a.id);
    await approveFinding(db, b.id);

    await until(() => rec.seen.length === 2, 8_000);
    expect(rec.seen).toEqual([String(a.id), String(b.id)]);
    expect(rec.maxInFlight).toBe(1);
    expect(headSeen).toEqual([String(head.id)]);

    release();
    await sup.stop();
  });

  it('never hands a waiting user message to the finding slot', async () => {
    await insertMessage(db, 'head');
    let release!: () => void;
    const held = new Promise<void>(resolve => (release = resolve));
    const rec = recorder();
    const sup = createTriageSupervisor({
      connect: () => Promise.resolve(db),
      spawn: async () => {
        await held;
        return TriageSpawn.worked;
      },
      spawnFinding: rec.spawn,
    });
    sup.start();
    await insertMessage(db, 'later user ask');
    const unapproved = await parkFinding(db, 'not approved', 'bug');
    await settle(600);
    expect(rec.seen).toEqual([]);
    expect(unapproved).toBeDefined();
    release();
    await sup.stop();
  });
});
