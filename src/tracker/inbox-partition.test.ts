/**
 * THE INBOX TILES PARTITION THE MESSAGE QUEUE.
 *
 * USER REPORT, 2026-09-20: the board read "Messages to triage 2" beside "Being triaged 1" with two
 * messages in the tracker. `UNPROCESSED_COUNT_QUERY` counts every message not yet triaged and the
 * `triaging` set is a SUBSET of it, so a held message was counted twice — once as waiting, once as
 * held — and the two tiles contradicted each other and the store at the same time.
 */
import { describe, expect, it } from 'vitest';
import type { TaskCounts } from './db/tasks.ts';
import { TrackerRuntime } from './runtime.ts';

const TALLY: TaskCounts = {
  open: 3,
  active: 1,
  blocked: 0,
  questions: 0,
  feedback: 0,
  done: 7,
  archived: 2,
  validating: 0,
  remaining: 4,
  parked: 0,
};

const fold = (unprocessed: number, triaging: number) =>
  new TrackerRuntime('/nowhere').boardCountsFrom(TALLY, unprocessed, triaging);

describe('the two inbox tiles', () => {
  it('never counts a held message as waiting as well', () => {
    const counts = fold(2, 1);
    expect(counts.unprocessed).toBe(1);
    expect(counts.triaging).toBe(1);
    // The inbox as a whole is still the size of the queue — the fix moves a message between
    // tiles, it does not lose one.
    expect(counts.unprocessed + (counts.triaging ?? 0)).toBe(2);
  });

  it('leaves a queue nobody is holding exactly as it is', () => {
    expect(fold(2, 0).unprocessed).toBe(2);
  });

  it('reads empty when the only message in the queue is the one being triaged', () => {
    const counts = fold(1, 1);
    expect(counts.unprocessed).toBe(0);
    expect(counts.triaging).toBe(1);
  });

  it('never goes negative when the two tallies disagree', () => {
    // They come from one transaction today; a tile that says "-1 messages" is the one reading that
    // could never be true, whatever the queries do later.
    expect(fold(0, 1).unprocessed).toBe(0);
  });
});
