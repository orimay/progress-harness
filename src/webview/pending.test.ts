import { describe, expect, it } from 'vitest';
import type { WebviewIntentBody } from '../shared/protocol.ts';
import {
  createPendingTracker,
  IntentTimeout,
  PENDING_TIMEOUT_MS,
  WORKING_TIMEOUT_MS,
} from './pending.ts';

/** A tracker whose clock and channel are the test's, so nothing here waits on real time. */
function harness() {
  const posted: (WebviewIntentBody & { id: string })[] = [];
  const timers = new Map<number, () => void>();
  const delays: number[] = [];
  let nextTimer = 1;
  let nextId = 1;
  const tracker = createPendingTracker({
    post: msg => posted.push(msg),
    mintId: () => `id-${nextId++}`,
    schedule: (fn, ms) => {
      const handle = nextTimer++;
      timers.set(handle, fn);
      delays.push(ms);
      return handle;
    },
    cancel: handle => timers.delete(handle as number),
  });
  return {
    posted,
    tracker,
    /** Fire every timer that has not been cancelled — i.e. let the timeout expire. */
    elapse: () => {
      for (const fn of [...timers.values()]) fn();
    },
    liveTimers: () => timers.size,
    delays,
  };
}

describe('pending intent tracker', () => {
  it('posts the intent with the id it waits on', () => {
    const h = harness();
    void h.tracker.send({ type: 'setPaused', paused: true });
    expect(h.posted).toEqual([{ type: 'setPaused', paused: true, id: 'id-1' }]);
    expect(h.tracker.pendingCount()).toBe(1);
  });

  it('resolves on intentSettled and stops waiting', async () => {
    const h = harness();
    const done = h.tracker.send({ type: 'boot' });
    expect(h.tracker.accept({ type: 'intentSettled', id: 'id-1' })).toBe(true);
    await expect(done).resolves.toBeUndefined();
    expect(h.tracker.pendingCount()).toBe(0);
    // The timeout must be cancelled, or a settled intent still fires one later.
    expect(h.liveTimers()).toBe(0);
  });

  it("rejects with the tracker's own words when the host refuses", async () => {
    const h = harness();
    const done = h.tracker.send({ type: 'moveTask', taskId: 'abc', before: 'zzz' });
    h.tracker.accept({ type: 'intentFailed', id: 'id-1', message: 'before task "zzz" not found' });
    await expect(done).rejects.toThrow('before task "zzz" not found');
  });

  it('rejects with a distinguishable error when no answer arrives', async () => {
    const h = harness();
    const done = h.tracker.send({ type: 'createTask', ask: 'x' });
    h.elapse();
    await expect(done).rejects.toBeInstanceOf(IntentTimeout);
    expect(h.tracker.pendingCount()).toBe(0);
    expect(PENDING_TIMEOUT_MS).toBeGreaterThan(30_000);
  });

  it('settles each intent independently and counts what is still in flight', async () => {
    const h = harness();
    const first = h.tracker.send({ type: 'boot' });
    const second = h.tracker.send({ type: 'resubscribe' });
    expect(h.tracker.pendingCount()).toBe(2);
    h.tracker.accept({ type: 'intentSettled', id: 'id-2' });
    await expect(second).resolves.toBeUndefined();
    expect(h.tracker.pendingCount()).toBe(1);
    h.tracker.accept({ type: 'intentSettled', id: 'id-1' });
    await expect(first).resolves.toBeUndefined();
  });

  it('ignores frames that are not acks, and acks for ids it never sent', () => {
    const h = harness();
    void h.tracker.send({ type: 'boot' });
    expect(h.tracker.accept({ type: 'error', message: 'unrelated' })).toBe(false);
    expect(h.tracker.accept({ type: 'intentSettled', id: 'from-another-window' })).toBe(false);
    // A duplicate ack is likewise a no-op rather than a second settle.
    expect(h.tracker.accept({ type: 'intentSettled', id: 'id-1' })).toBe(true);
    expect(h.tracker.accept({ type: 'intentSettled', id: 'id-1' })).toBe(false);
  });

  it("runs a send's confirm hook on `confirmed`, and still waits for the real ack", async () => {
    const h = harness();
    let painted = 0;
    const done = h.tracker.send(
      { type: 'finishTask', taskId: 'a' },
      { onConfirm: () => painted++ },
    );
    expect(painted).toBe(0);
    expect(h.tracker.accept({ type: 'confirmed', id: 'id-1' })).toBe(true);
    expect(painted).toBe(1);
    // NOT an ack: the write's outcome is still coming, so the intent stays pending and its
    // timeout stays armed.
    expect(h.tracker.pendingCount()).toBe(1);
    expect(h.liveTimers()).toBe(1);
    expect(h.tracker.accept({ type: 'intentSettled', id: 'id-1' })).toBe(true);
    await expect(done).resolves.toBeUndefined();
    expect(h.tracker.pendingCount()).toBe(0);
    expect(painted).toBe(1);
  });

  it('ignores a `confirmed` for an id it never sent', () => {
    const h = harness();
    void h.tracker.send({ type: 'boot' });
    expect(h.tracker.accept({ type: 'confirmed', id: 'from-another-window' })).toBe(false);
  });

  it('swaps the 35s clock for the long one once the host says it has the intent', async () => {
    const h = harness();
    const done = h.tracker.send({ type: 'boot' });
    expect(h.tracker.accept({ type: 'intentReceived', id: 'id-1' })).toBe(true);
    expect(h.liveTimers()).toBe(1);
    expect(h.delays).toEqual([PENDING_TIMEOUT_MS, WORKING_TIMEOUT_MS]);
    h.elapse();
    await expect(done).rejects.toThrow('has not finished it within 5 min');
  });
});
