import { beforeEach, describe, expect, it } from 'vitest';
import {
  activityHistoryPage,
  historyEvents,
  historyPage,
  resetActivityHistory,
  type WorkLogRow,
} from './activity-history.ts';

/**
 * THE WALK INTO THE PAST — the half of the activity dialog that the session feed could never do.
 *
 * `activity.ts` refuses anything stamped before the window opened, on purpose. This file is the
 * other source: the tracker's own `work_log`, read over every task and paged backwards. What it
 * pins is the ordering (one global list, not one list per task), the cursor (strictly older, so a
 * scroll cannot loop on the boundary line) and the honesty of `more`.
 */
describe('the activity history read off the work log', () => {
  beforeEach(resetActivityHistory);

  const rows: WorkLogRow[] = [
    {
      taskId: 'aaa111',
      entries: [
        '[2026-09-10T08:00:00.000Z] filed the intent',
        '[2026-09-14T08:00:00.000Z] [finding] the cap was the timeout',
      ],
    },
    {
      taskId: 'bbb222',
      entries: [
        '[2026-09-12T08:00:00.000Z] [decision] kept the FIFO queue',
        '[2026-09-16T08:00:00.000Z] wired the supervisor',
      ],
    },
  ];

  it('interleaves the tasks into ONE list, newest first', () => {
    // The point of the whole module: history is a timeline, not a per-task log. A read that kept
    // the tasks apart would page task by task and jump around in time.
    expect(historyEvents(rows).map(e => `${e.taskId} ${e.at}`)).toEqual([
      'bbb222 2026-09-16T08:00:00.000Z',
      'aaa111 2026-09-14T08:00:00.000Z',
      'bbb222 2026-09-12T08:00:00.000Z',
      'aaa111 2026-09-10T08:00:00.000Z',
    ]);
  });

  it('keeps the marker the worker wrote, so a finding is still a finding years later', () => {
    expect(historyEvents(rows).map(e => e.kind)).toEqual([
      'progress',
      'finding',
      'decision',
      'progress',
    ]);
    expect(historyEvents(rows)[1].text).toBe('the cap was the timeout');
  });

  it('gives an unstamped line the stamp of the entry above it in its own log', () => {
    // `work_log` is append-only, so the line before it is a true lower bound. Dropping it would
    // lose a worker's words; guessing a later time would put them at an hour it never spoke.
    const events = historyEvents([
      { taskId: 'ccc333', entries: ['[2026-09-11T08:00:00.000Z] one', 'two with no stamp'] },
    ]);
    expect(events.map(e => [e.text, e.at])).toEqual([
      ['one', '2026-09-11T08:00:00.000Z'],
      ['two with no stamp', '2026-09-11T08:00:00.000Z'],
    ]);
  });

  it('drops a line that cannot be placed in time at all', () => {
    // Nothing above it to inherit from: it cannot be paged into a time-ordered walk, and inventing
    // a place for it would be the one thing a log must not do.
    expect(historyEvents([{ taskId: 'ddd444', entries: ['no stamp anywhere'] }])).toEqual([]);
  });

  it('pages strictly OLDER than the cursor, so the boundary line is never re-sent', () => {
    const all = historyEvents(rows);
    const page = historyPage(all, '2026-09-14T08:00:00.000Z', 10);
    expect(page.events.map(e => e.at)).toEqual([
      '2026-09-12T08:00:00.000Z',
      '2026-09-10T08:00:00.000Z',
    ]);
    expect(page.more).toBe(false);
  });

  it('says there is more only when there actually is', () => {
    const all = historyEvents(rows);
    expect(historyPage(all, undefined, 2)).toMatchObject({ more: true });
    expect(historyPage(all, undefined, 4)).toMatchObject({ more: false });
  });

  it('answers the first page with the newest lines there are', () => {
    expect(historyPage(historyEvents(rows), undefined, 1).events[0].at).toBe(
      '2026-09-16T08:00:00.000Z',
    );
  });

  it('reads the tracker ONCE for a whole walk, however many pages the reader scrolls', async () => {
    let reads = 0;
    const read = (): Promise<WorkLogRow[]> => {
      reads++;
      return Promise.resolve(rows);
    };
    const first = await activityHistoryPage(read, undefined, 2);
    const second = await activityHistoryPage(read, first.events[1].at, 2);
    expect(reads).toBe(1);
    expect(second.events.map(e => e.at)).toEqual([
      '2026-09-12T08:00:00.000Z',
      '2026-09-10T08:00:00.000Z',
    ]);
  });

  it('re-reads when the dialog is opened again — a page with no cursor', async () => {
    let reads = 0;
    const read = (): Promise<WorkLogRow[]> => {
      reads++;
      return Promise.resolve(rows);
    };
    await activityHistoryPage(read, undefined, 2);
    await activityHistoryPage(read, undefined, 2);
    // Otherwise a window left open for a day pages through a history frozen at the moment it was
    // first looked at.
    expect(reads).toBe(2);
  });

  it('does not remember a failed read as an empty history', async () => {
    let attempt = 0;
    const read = (): Promise<WorkLogRow[]> => {
      attempt++;
      return attempt === 1 ? Promise.reject(new Error('tracker offline')) : Promise.resolve(rows);
    };
    await expect(activityHistoryPage(read, undefined, 10)).rejects.toThrow('tracker offline');
    // A cursor page, so nothing but the dropped cache can make it read again.
    const retry = await activityHistoryPage(read, '2026-09-30T00:00:00.000Z', 10);
    expect(retry.events).toHaveLength(4);
  });
});
