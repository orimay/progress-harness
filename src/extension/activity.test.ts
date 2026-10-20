import { beforeEach, describe, expect, it } from 'vitest';
import { createActivityFeed } from './activity.ts';

const {
  feed: activityFeed,
  doneThisSession,
  foldWorkLog,
  noteDoneTotal,
  record: recordActivity,
  reset: resetActivity,
} = createActivityFeed();

describe('the activity feed', () => {
  /** Every stamp in these tests is "this session" relative to this baseline. */
  const SESSION_START = '2026-09-16T08:00:00.000Z';
  beforeEach(() => {
    resetActivity(SESSION_START);
  });

  it('paints newest first — the answer to "what just happened" is the top line', () => {
    recordActivity({ kind: 'system', text: 'first', at: '2026-09-16T10:00:00.000Z' });
    recordActivity({ kind: 'system', text: 'second', at: '2026-09-16T10:00:01.000Z' });
    expect(activityFeed().map(e => e.text)).toEqual(['second', 'first']);
  });

  it("reads the workers' own work-log lines, stamp and all", () => {
    foldWorkLog([
      { taskId: 'abc123', entries: ['[2026-09-16T09:00:00.000Z] wired the supervisor'] },
    ]);
    const [entry] = activityFeed();
    expect(entry).toMatchObject({
      kind: 'progress',
      taskId: 'abc123',
      at: '2026-09-16T09:00:00.000Z',
      text: 'wired the supervisor',
    });
  });

  it('separates a finding and a decision from ordinary progress', () => {
    foldWorkLog([
      {
        taskId: 'abc123',
        entries: [
          '[2026-09-16T09:00:00.000Z] [finding] the cap was the timeout, not the model',
          '[2026-09-16T09:01:00.000Z] [decision] kept the FIFO queue; a field would drift',
        ],
      },
    ]);
    expect(activityFeed().map(e => e.kind)).toEqual(['decision', 'finding']);
    expect(activityFeed()[0].text).toBe('kept the FIFO queue; a field would drift');
  });

  it('reads the lane a work-log line was written by, finding marker and all', () => {
    foldWorkLog([
      {
        taskId: 'abc123',
        entries: [
          '[2026-09-16T09:00:00.000Z] [task] built it',
          '[2026-09-16T09:01:00.000Z] [validator] [finding] re-ran, exit 0',
          '[2026-09-16T09:02:00.000Z] [triage] filed it',
          '[2026-09-16T09:03:00.000Z] no marker at all',
          '[2026-09-16T09:04:00.000Z] [handoff] next step',
        ],
      },
    ]);
    expect(activityFeed().map(e => [e.lane, e.kind, e.text])).toEqual([
      [undefined, 'progress', '[handoff] next step'],
      [undefined, 'progress', 'no marker at all'],
      ['triage', 'progress', 'filed it'],
      ['validate', 'finding', 're-ran, exit 0'],
      ['task', 'progress', 'built it'],
    ]);
  });

  it('adds a work-log line once, however often the board re-reads it', () => {
    const rows = [{ taskId: 'abc123', entries: ['[2026-09-16T09:00:00.000Z] built it'] }];
    foldWorkLog(rows);
    foldWorkLog(rows);
    foldWorkLog([
      { taskId: 'abc123', entries: [...rows[0].entries, '[2026-09-16T09:05:00.000Z] tested it'] },
    ]);
    expect(activityFeed()).toHaveLength(2);
  });

  it('orders a late-read work-log line by when the WORKER wrote it, not when it was read', () => {
    recordActivity({
      kind: 'worker',
      text: 'worker task returned',
      at: '2026-09-16T09:10:00.000Z',
    });
    foldWorkLog([{ taskId: 'abc123', entries: ['[2026-09-16T09:05:00.000Z] built it'] }]);
    expect(activityFeed().map(e => e.text)).toEqual(['worker task returned', 'built it']);
  });

  it('keeps an unparseable entry written after this task was first read', () => {
    foldWorkLog([{ taskId: 'abc123', entries: [] }]);
    foldWorkLog([{ taskId: 'abc123', entries: ['no stamp at all'] }]);
    expect(activityFeed()[0]).toMatchObject({ kind: 'progress', text: 'no stamp at all' });
  });

  /**
   * The reported bug: the board hands `foldWorkLog` the work log of EVERY live task, including
   * tasks nobody is working — open ones, ones parked on a question, ones half-done in a previous
   * window. Their logs are history, and painting them made the feed claim progress on a task no
   * lane had touched.
   */
  it('never paints the backlog: history older than this session is not activity', () => {
    foldWorkLog([
      {
        taskId: 'oldtask',
        entries: [
          '[2026-09-15T12:00:00.000Z] worked on this yesterday',
          '[2026-09-16T09:00:00.000Z] and again this session',
        ],
      },
    ]);
    expect(activityFeed().map(e => e.text)).toEqual(['and again this session']);
  });

  it("does not paint a live task's unstamped history the first time it is read", () => {
    foldWorkLog([{ taskId: 'oldtask', entries: ['some entry with no stamp'] }]);
    expect(activityFeed()).toEqual([]);
  });

  it('never lets a skipped backlog line resurface on a later read', () => {
    const entries = ['[2026-09-15T12:00:00.000Z] yesterday'];
    foldWorkLog([{ taskId: 'oldtask', entries }]);
    foldWorkLog([{ taskId: 'oldtask', entries }]);
    expect(activityFeed()).toEqual([]);
  });

  it('bounds how far one chatty task can push the rest of the feed back', () => {
    const entries = Array.from(
      { length: 50 },
      (_, i) => `[2026-09-16T09:00:${String(i).padStart(2, '0')}.000Z] step ${i}`,
    );
    foldWorkLog([{ taskId: 'abc123', entries }], 20);
    expect(activityFeed()).toHaveLength(20);
    expect(activityFeed()[0].text).toBe('step 49');
  });

  it("is emptied by a root switch — another project's history is not this one's", () => {
    recordActivity({ kind: 'system', text: 'something' });
    resetActivity();
    expect(activityFeed()).toEqual([]);
  });
});

describe('tasks finished since this window opened', () => {
  beforeEach(() => {
    resetActivity('2026-09-16T08:00:00.000Z');
  });

  it('counts nothing off the first total it sees — the backlog of done tasks is not news', () => {
    noteDoneTotal(2309);
    expect(doneThisSession()).toBe(0);
  });

  it('counts the rises, so it is what THIS window watched finish', () => {
    noteDoneTotal(2309);
    noteDoneTotal(2310);
    noteDoneTotal(2313);
    expect(doneThisSession()).toBe(4);
  });

  it('never goes down when a finished task comes back out of done', () => {
    noteDoneTotal(2309);
    noteDoneTotal(2312);
    // A validator's `reject` unverifies a task: the all-time total drops, but three completions
    // were still witnessed here and un-counting them would rewrite what the user saw happen.
    noteDoneTotal(2311);
    expect(doneThisSession()).toBe(3);
    noteDoneTotal(2312);
    expect(doneThisSession()).toBe(4);
  });

  it('starts again at 0 on a reload or a folder switch, exactly like the feed', () => {
    noteDoneTotal(2309);
    noteDoneTotal(2311);
    expect(doneThisSession()).toBe(2);
    resetActivity('2026-09-16T09:00:00.000Z');
    expect(doneThisSession()).toBe(0);
    // And the tracker it now reads has its own, unrelated total — which is a baseline again.
    noteDoneTotal(41);
    expect(doneThisSession()).toBe(0);
  });
});
