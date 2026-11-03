// oxlint-disable typescript/require-await -- see below
// A test double that stands in for an async port is `async` because the PORT is — `spawn`,
// `judge`, `taskState`, `query` all return promises — not because it has anything to await. The
// rule reads the body and cannot see the contract; a forgotten await is still caught by
// `no-floating-promises`, which stays on.
import { describe, expect, it } from 'vitest';
import { createSnapshotPusher } from './snapshot-pusher.ts';

/**
 * The board's push path must never let two reads interleave: a snapshot is a multi-SELECT read,
 * and two of them finishing out of order is how an OLDER read overwrites a NEWER one and paints a
 * stale board until the next write. These cases pin the two properties the pump exists for — one
 * run at a time, and concurrent requests collapsed to one latest-wins follow-up.
 */
describe('createSnapshotPusher — the board repaints converge, never regress', () => {
  it('runs pushes one at a time, never two reads in flight', async () => {
    let active = 0;
    let peak = 0;
    const runs: string[] = [];
    const { push } = createSnapshotPusher(async () => {
      active++;
      peak = Math.max(peak, active);
      await new Promise(resolve => setTimeout(resolve, 5));
      runs.push('run');
      active--;
    });

    await Promise.all([push(), push(), push()]);
    expect(peak).toBe(1);
    expect(runs.length).toBeGreaterThanOrEqual(2);
  });

  it('collapses concurrent requests into exactly one follow-up reading the newest state', async () => {
    const order: string[] = [];
    let releaseFirst!: () => void;
    const gate = new Promise<void>(resolve => {
      releaseFirst = resolve;
    });
    let runs = 0;
    const { push } = createSnapshotPusher(async () => {
      runs++;
      order.push(`start${runs}`);
      if (runs === 1) await gate;
      order.push(`end${runs}`);
    });

    // The first push's run body runs synchronously up to its gate, so by the time `push()` returns,
    // run 1 is in flight. The pushes that follow while it is blocked must collapse into ONE
    // follow-up, not queue two, and must resolve only once that follow-up has landed.
    const first = push();
    const second = push();
    const third = push();

    releaseFirst();
    await Promise.all([first, second, third]);

    expect(runs).toBe(2);
    expect(order).toEqual(['start1', 'end1', 'start2', 'end2']);
    expect(order[order.length - 1]).toBe('end2');
  });

  it('drains a run requested while the follow-up is already in flight', async () => {
    let runs = 0;
    const gates: (() => void)[] = [];
    const { push } = createSnapshotPusher(async () => {
      runs++;
      await new Promise<void>(resolve => gates.push(resolve));
    });

    const first = push(); // run 1 blocks on gates[0]
    const second = push(); // coalesced into follow-up (run 2)
    gates[0](); // run 1 finishes
    // Wait for the follow-up (run 2) to reach its own gate — microtask scheduling is
    // non-deterministic, so poll rather than assume a fixed number of turns.
    while (runs < 2) await new Promise(resolve => setTimeout(resolve, 0));
    const third = push(); // arrives while run 2 is in flight — becomes run 3
    gates[1]();
    while (runs < 3) await new Promise(resolve => setTimeout(resolve, 0));
    gates[2]();
    await Promise.all([first, second, third]);

    expect(runs).toBe(3);
  });

  it('keeps pushing after a run that throws — one failure does not wedge the board', async () => {
    let fail = true;
    const { push } = createSnapshotPusher(async () => {
      if (fail) throw new Error('tracker build blew up');
    });

    await expect(push()).rejects.toThrow('tracker build blew up');
    fail = false;
    await expect(push()).resolves.toBeUndefined();
  });
});

/**
 * USER REPORT, 2026-10-01: "Keep seeing 'the board did not answer within 35s' even if everything is
 * fine". A board intent is acked only once its repaint has landed, and the repaint waited for the
 * WHOLE cascade: with workers writing, a live push arrives during every read, so the cascade — and
 * the ack — never settled until the board went quiet.
 */
describe('createSnapshotPusher — a push settles with the read that covers it', () => {
  it('resolves after its own follow-up even while later pushes keep the pump busy', async () => {
    let runs = 0;
    const gates: (() => void)[] = [];
    const { push } = createSnapshotPusher(async () => {
      runs++;
      await new Promise<void>(resolve => gates.push(resolve));
    });
    const turn = () => new Promise(resolve => setTimeout(resolve, 0));

    void push(); // run 1, in flight
    let settled = false;
    void push().then(() => {
      settled = true;
    }); // covered by run 2
    gates[0]();
    while (runs < 2) await turn();
    // A worker's write lands during run 2: it needs run 3, but the push above does not.
    void push();
    gates[1]();
    while (runs < 3) await turn();
    await turn();

    expect(settled).toBe(true);
    gates[2]();
  });

  it('a push made while a run is in flight still waits for a run that started after it', async () => {
    let runs = 0;
    const gates: (() => void)[] = [];
    const { push } = createSnapshotPusher(async () => {
      runs++;
      await new Promise<void>(resolve => gates.push(resolve));
    });
    const turn = () => new Promise(resolve => setTimeout(resolve, 0));

    void push(); // run 1, in flight — read before the write below
    let settled = false;
    void push().then(() => {
      settled = true;
    });
    gates[0]();
    await turn();
    expect(settled).toBe(false);
    while (runs < 2) await turn();
    gates[1]();
    await turn();
    expect(settled).toBe(true);
  });
});

describe('createSnapshotPusher — a folder read never queues behind another folder', () => {
  it('starts the switched-to folder read at once while the old folder read is in flight', async () => {
    let root = 'A';
    let releaseA!: () => void;
    const gateA = new Promise<void>(resolve => {
      releaseA = resolve;
    });
    const order: string[] = [];
    const { push } = createSnapshotPusher(
      async () => {
        const mine = root;
        order.push(`start${mine}`);
        if (mine === 'A') await gateA;
        order.push(`end${mine}`);
      },
      () => root,
    );
    const a = push();
    root = 'B';
    await push();
    expect(order).toEqual(['startA', 'startB', 'endB']);
    releaseA();
    await a;
  });

  it('still runs two pushes of the same folder one at a time', async () => {
    let active = 0;
    let peak = 0;
    const { push } = createSnapshotPusher(
      async () => {
        active++;
        peak = Math.max(peak, active);
        await new Promise(resolve => setTimeout(resolve, 5));
        active--;
      },
      () => 'A',
    );
    await Promise.all([push(), push(), push()]);
    expect(peak).toBe(1);
  });

  it('tells the run how long its push waited in the queue', async () => {
    const waits: number[] = [];
    let release!: () => void;
    const gate = new Promise<void>(resolve => {
      release = resolve;
    });
    let n = 0;
    const { push } = createSnapshotPusher(async ({ queuedMs }) => {
      waits.push(queuedMs);
      if (n++ === 0) await gate;
    });
    const first = push();
    const second = push();
    await new Promise(resolve => setTimeout(resolve, 30));
    release();
    await Promise.all([first, second]);
    expect(waits[0]).toBeLessThan(20);
    expect(waits[1]).toBeGreaterThanOrEqual(25);
  });
});
