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
