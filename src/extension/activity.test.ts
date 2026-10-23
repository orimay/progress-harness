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

describe('a lane waiting on a cap', () => {
  const SESSION_START = '2026-10-23T08:00:00.000Z';
  beforeEach(() => {
    resetActivity(SESSION_START);
  });

  const capped = (left: string): string =>
    `claude:personal is capped until Sat 00:00 (in ${left}), and its next step "OC" is capped as well (until Sat 02:00 (in 2h ${left})) — the lane waits for the reset`;
  const waiting = (left: string): string =>
    `2 waiting — none of them can be tried yet, the next comes back in ${left}`;
  const OC = 'OC is capped until 30 Oct 01:04 (in 160h 16m) — the lane waits for the reset';

  /** One 5-minute cycle as the lanes log it: a start that at once hits the cap, and the validate lane's queue. */
  const cycle = (minute: number, task: string): void => {
    const at = (s: number): string => `2026-10-23T08:${String(minute).padStart(2, '0')}:${String(s).padStart(2, '0')}.000Z`;
    recordActivity({ kind: 'lane', lane: 'task', text: `task worker on task:${task}`, phase: 'start', at: at(0) });
    recordActivity({ kind: 'lane', lane: 'validate', text: waiting(`${30 - minute}s`), phase: 'wait', at: at(1) });
    recordActivity({ kind: 'lane', lane: 'task', text: capped(`${60 - minute}m`), phase: 'wait', at: at(1) });
    recordActivity({ kind: 'lane', lane: 'validate', text: waiting(`${29 - minute}s`), phase: 'wait', at: at(2) });
    recordActivity({ kind: 'lane', lane: 'validate', text: OC, phase: 'wait', at: at(5) });
  };

  it('holds one entry per waiting line however many cycles repeat it, countdown updated in place', () => {
    for (const [minute, task] of [[10, 'aaa'], [15, 'bbb'], [20, 'aaa'], [25, 'bbb']] as const) cycle(minute, task);
    const task = activityFeed().filter(e => e.lane === 'task');
    const validate = activityFeed().filter(e => e.lane === 'validate');
    expect(task.map(e => e.text)).toEqual([capped('35m')]);
    expect(task[0].at).toBe('2026-10-23T08:25:01.000Z');
    expect(validate.map(e => e.text)).toEqual([OC, waiting('4s')]);
  });

  it('names the reset time once per entry', () => {
    cycle(10, 'aaa');
    cycle(15, 'aaa');
    const text = activityFeed().find(e => e.lane === 'task')?.text ?? '';
    expect(text.match(/Sat 00:00/g)).toHaveLength(1);
  });

  it('keeps a start that did not hit the cap, and starts a new entry for a cap after real work', () => {
    cycle(10, 'aaa');
    recordActivity({ kind: 'lane', lane: 'task', text: 'task worker on task:ccc', phase: 'start', at: '2026-10-23T08:12:00.000Z' });
    foldWorkLog([{ taskId: 'ccc', entries: ['[2026-10-23T08:13:00.000Z] [task] built it'] }]);
    recordActivity({ kind: 'lane', lane: 'task', text: capped('40m'), phase: 'wait', at: '2026-10-23T08:30:00.000Z' });
    expect(activityFeed().filter(e => e.lane === 'task').map(e => e.text)).toEqual([
      capped('40m'),
      'built it',
      'task worker on task:ccc',
      capped('50m'),
    ]);
  });

  it('keeps a start the lane only left minutes later — that worker ran', () => {
    recordActivity({ kind: 'lane', lane: 'task', text: 'task worker on task:ddd', phase: 'start', at: '2026-10-23T08:10:00.000Z' });
    recordActivity({ kind: 'lane', lane: 'task', text: capped('40m'), phase: 'wait', at: '2026-10-23T08:30:00.000Z' });
    expect(activityFeed().map(e => e.text)).toEqual([capped('40m'), 'task worker on task:ddd']);
  });

  it('never collapses a different wait into an old one', () => {
    recordActivity({ kind: 'lane', lane: 'task', text: capped('40m'), phase: 'wait', at: '2026-10-23T08:10:00.000Z' });
    recordActivity({ kind: 'lane', lane: 'task', text: 'claude:work is capped until 19:01 (in 9h) — the lane waits for the reset', phase: 'wait', at: '2026-10-23T08:15:00.000Z' });
    expect(activityFeed()).toHaveLength(2);
  });

  it('leaves lines recorded without a phase alone, even identical ones', () => {
    recordActivity({ kind: 'lane', lane: 'task', text: 'task supervisor stopped', at: '2026-10-23T08:10:00.000Z' });
    recordActivity({ kind: 'lane', lane: 'task', text: 'task supervisor stopped', at: '2026-10-23T08:15:00.000Z' });
    expect(activityFeed()).toHaveLength(2);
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
