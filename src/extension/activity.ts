/**
 * THE ACTIVITY FEED: what the workers have been doing, in time order, in words a person reads.
 *
 * The board could say a lane was `working` and which worker held it, and nothing else — no history.
 * Once a worker returned, everything it had done was gone from the screen; the only record was the
 * "Progress" output channel, which is a debug log, not something to watch work in.
 *
 * TWO SOURCES, ONE LIST:
 *
 *   1. HOST EVENTS — a worker started, returned or failed; a lane went held and why; the user
 *      paused. The host is the only thing that knows these, and it knows them the instant they
 *      happen, so they are stamped when recorded.
 *   2. THE WORKERS' OWN WORDS — the `work_log` entries the task/validate briefs require after every
 *      real chunk of work, including the `[finding]` / `[decision]` lines. They are already written
 *      to the tracker and already read by the board's task query, so folding them in costs NO extra
 *      read: `foldWorkLog` is handed the rows the snapshot has in hand anyway.
 *
 * NOT PERSISTED, deliberately. The feed is "what is going on right now" and it is rebuilt from the
 * moment the window opened. The durable record already exists — it is the tracker's own `work_log`
 * on each task, which is what a resume and the validator read. A second persisted copy here would
 * be a second source of truth for the same sentences.
 *
 * REACHING FURTHER BACK than this buffer is `activity-history.ts`'s job, and it reads that same
 * durable `work_log` rather than growing this one: the feed here rides in EVERY snapshot, so its
 * size is a cost paid on every tracker change, while history travels only when a reader has opened
 * the activity dialog and scrolled.
 *
 * The entries carry `taskId` so the webview can link each line into the task it is about.
 *
 * ONE FEED PER OPEN FOLDER (`createActivityFeed`): a window keeps several tracker folders working at
 * once, and lines about one folder's tasks read as another's history — their task links would
 * point at ids that tracker does not hold.
 */
import type { ActivityEvent, ActivityLane, ActivityKind, BoardTaskLogEntry, WorkerRole } from '../shared/protocol.ts';

/**
 * How many entries the feed keeps. Enough to cover a long unattended run (a task worker emits a
 * handful of progress lines per task), bounded because the whole feed rides in every snapshot.
 */
const MAX_EVENTS = 300;

/** What a lane line says about the lane: a worker starting, or the lane waiting (capped, held, queued). */
export type FeedPhase = 'start' | 'wait';

/** A start a wait follows within this long is a worker the wait stopped before it ran. */
const START_RETRACT_MS = 60_000;

/** A wait line with its countdowns ("in 14h 17m", "in 3s") taken out — the same wait however long is left. */
function waitKey(text: string): string {
  return text.replace(/\bin \d+[smhd](?: \d+[smhd])*/g, 'in …');
}

/**
 * A `work_log` entry as the tracker stores it: `[<ISO stamp>] <text>`, where the text may itself be
 * prefixed `[finding]` or `[decision]` (the brief asks for exactly those two markers). Anything that
 * does not match is still shown — with the stamp we do have — rather than dropped.
 */
export function parseEntry(entry: string): BoardTaskLogEntry {
  const stamped = /^\[([^\]]+)\]\s*([\s\S]*)$/.exec(entry.trim());
  const at = stamped && !Number.isNaN(Date.parse(stamped[1])) ? stamped[1] : undefined;
  let rest = (at && stamped ? stamped[2] : entry).trim();
  // The lane mark `progress` writes after the stamp (`runProgress` in `tracker/step.ts`).
  const laned = /^\[(task|triage|validator)\]\s*([\s\S]*)$/.exec(rest);
  const lane = laned ? LANE_MARK[laned[1]] : undefined;
  if (laned) rest = laned[2].trim();
  const marked = /^\[(finding|decision)\]\s*([\s\S]*)$/i.exec(rest);
  if (marked) {
    return { at, kind: marked[1].toLowerCase() as BoardTaskLogEntry['kind'], lane, text: marked[2].trim() };
  }
  return { at, kind: 'progress', lane, text: rest };
}

const LANE_MARK: Record<string, WorkerRole> = { task: 'task', triage: 'triage', validator: 'validate' };

export interface ActivityFeed {
  /** Record one thing the host itself observed. Stamped now — this is the moment it happened. */
  record: (event: {
    kind: ActivityKind;
    text: string;
    lane?: ActivityLane;
    taskId?: string;
    at?: string;
    phase?: FeedPhase;
  }) => void;
  foldWorkLog: (
    rows: { taskId: string; entries: string[] }[],
    perTask?: number,
    ours?: ReadonlySet<string>,
  ) => { taskId: string; at: string }[];
  noteDoneTotal: (total: number) => void;
  doneThisSession: () => number;
  noteFulfilledTotal: (total: number) => void;
  fulfilledThisSession: () => number;
  feed: (limit?: number) => ActivityEvent[];
  reset: (at?: string) => void;
}

/** A fresh, empty feed, started now. */
export function createActivityFeed(): ActivityFeed {
  /** Oldest first while stored — `feed()` is what decides paint order. */
  let events: ActivityEvent[] = [];

  /** Work-log lines already folded in, so a repaint does not re-add every entry it re-reads. */
  const seenWorkLog = new Set<string>();

  /**
   * When this session's feed started. THE line that keeps the feed honest.
   *
   * `foldWorkLog` is handed the work log of every LIVE task — which includes tasks nobody is working:
   * anything open, parked on a question, or half-done from a previous window. Those rows carry the
   * logs their earlier workers wrote, sometimes days old. Folded in blindly they read as activity, and
   * the user sees "progress" on a task no lane has touched — the exact complaint this answers.
   *
   * So a fold only EMITS a line that belongs to this session; anything older is marked seen (it must
   * never reappear later) and never painted. A line with no parseable stamp is judged by whether its
   * task was already known: pre-existing history on the first read of that task, otherwise something
   * that was just written.
   */
  let sessionStart = new Date().toISOString();

  /** Tasks whose log this session has already read at least once — see `sessionStart`. */
  const foldedTasks = new Set<string>();

  /** Monotonic, so two events stamped in the same millisecond still have distinct keys. */
  let seq = 0;

  /** The `phase` a lane line was recorded with, by event id — see `record`. */
  const phases = new Map<string, FeedPhase>();

  function push(event: Omit<ActivityEvent, 'id'>, id = `e${++seq}`): void {
    events.push({ ...event, id });
    if (events.length > MAX_EVENTS) {
      for (const gone of events.slice(0, -MAX_EVENTS)) phases.delete(gone.id);
      events = events.slice(-MAX_EVENTS);
    }
  }

  /**
   * Record one thing the host itself observed. Stamped now — this is the moment it happened.
   *
   * A CAPPED LANE IS ONE LINE, NOT ONE EVERY 5 MINUTES. A lane held on a cap looks again on a timer,
   * and each look re-says the same wait with a fresher countdown — and, for the task lane, first
   * says "task worker on <id>" for a worker the cap stops before it runs. Hours of that buried the
   * feed. So a `wait` line takes the place of the same wait (countdowns aside) anywhere in its lane's
   * run of waits, and moves to the top with the new countdown; and a `start` a wait follows at once,
   * with nothing between, is taken back — that worker never ran. Anything else on the lane (a worker
   * that did run, its work-log lines, a line with no phase) ends the run, so the next wait is news.
   */
  function record(event: {
    kind: ActivityKind;
    text: string;
    lane?: ActivityLane;
    taskId?: string;
    at?: string;
    phase?: FeedPhase;
  }): void {
    const at = event.at ?? new Date().toISOString();
    let id: string | undefined;
    if (event.phase === 'wait' && event.lane) {
      const lane = events.filter(e => e.lane === event.lane);
      const latest = lane.at(-1);
      if (
        latest &&
        phases.get(latest.id) === 'start' &&
        Date.parse(at) - Date.parse(latest.at) <= START_RETRACT_MS
      ) {
        dropEvent(latest.id);
        lane.pop();
      }
      const key = waitKey(event.text);
      for (let i = lane.length - 1; i >= 0 && phases.get(lane[i].id) === 'wait'; i--) {
        if (waitKey(lane[i].text) !== key) continue;
        id = lane[i].id;
        dropEvent(id);
        break;
      }
    }
    id ??= `e${++seq}`;
    if (event.phase) phases.set(id, event.phase);
    push({ at, kind: event.kind, text: event.text, lane: event.lane, taskId: event.taskId }, id);
  }

  function dropEvent(id: string): void {
    events = events.filter(e => e.id !== id);
    phases.delete(id);
  }

  /**
   * Fold the workers' own progress lines into the feed. Called with the task rows the snapshot read
   * anyway; every line is added at most once, keyed by task + exact text.
   *
   * `perTask` bounds how far back one task can push the feed: a long-running task with fifty logged
   * steps must not evict every other lane's history on the first repaint that sees it.
   */
  function foldWorkLog(
    rows: { taskId: string; entries: string[] }[],
    perTask = 20,
    /**
     * Tasks a harness lane has held this session. A line from any OTHER task is marked `external`:
     * the tracker is shared, so a Claude Code session with the plugin — or a leftover claim from a
     * previous window — writes work-log lines the harness never asked for. Painting those as ordinary
     * feed lines is what made a task no lane was on look like the lane's current work. Omit the set
     * and nothing is marked (the shape the tests use for plain folding).
     */
    ours?: ReadonlySet<string>,
  ): { taskId: string; at: string }[] {
    const emitted: { taskId: string; at: string }[] = [];
    for (const row of rows) {
      const known = foldedTasks.has(row.taskId);
      foldedTasks.add(row.taskId);
      for (const entry of row.entries.slice(-perTask)) {
        const key = `${row.taskId}|${entry}`;
        if (seenWorkLog.has(key)) continue;
        seenWorkLog.add(key);
        const parsed = parseEntry(entry);
        // Older than this window, or unstamped history found on the first read of this task: seen,
        // so it can never surface later, but never painted — it is not activity, it is backlog.
        if (parsed.at ? parsed.at < sessionStart : !known) continue;
        const at = parsed.at ?? new Date().toISOString();
        emitted.push({ taskId: row.taskId, at });
        push({
          at,
          kind: parsed.kind,
          text: parsed.text,
          lane: parsed.lane,
          taskId: row.taskId,
          external: ours ? !ours.has(row.taskId) : undefined,
        });
      }
    }
    // Oldest-first inside the buffer, so a batch of back-dated work-log lines lands in the right
    // place instead of at the end just because it was read late.
    events.sort((a, b) => a.at.localeCompare(b.at));
    // Returned because a work-log line IS the worker talking: it is the other half of the quiet
    // clock (`agents.ts` / `quietFor`), which otherwise only hears the step-log poll.
    return emitted;
  }

  /**
   * HOW MANY TASKS HAVE BEEN FINISHED SINCE THIS WINDOW OPENED.
   *
   * Same lifetime as the feed above, and for the same reason: this is "what has happened while you
   * were watching", not a durable statistic. A reload starts it at 0, a root switch starts it at 0
   * (`reset` clears both), and nothing is persisted — the tracker's own `done` rows are the
   * durable record, and a per-day tally read off them would be a second source of truth for it.
   *
   * It is fed the tracker's ALL-TIME `done` total on every snapshot, and accumulates the RISES in
   * that total. The first total seen is the baseline and counts nothing: tasks finished before this
   * window opened are not this window's news. Only rises are added, so a task that comes back out of
   * `done` (a validator's `reject`, an un-archive) lowers the total without ever lowering the count
   * of completions this session actually witnessed.
   */
  let lastDoneTotal: null | number = null;
  let doneSession = 0;

  /** Feed the all-time `done` total from a fresh snapshot. Safe to call on every repaint. */
  function noteDoneTotal(total: number): void {
    if (!Number.isFinite(total)) return;
    if (lastDoneTotal !== null && total > lastDoneTotal) doneSession += total - lastDoneTotal;
    lastDoneTotal = total;
  }

  /** Tasks finished since this window opened — the figure the board paints. */
  function doneThisSession(): number {
    return doneSession;
  }

  // Messages fulfilled this session: the same rises-only fold, over the all-time fulfilled total.
  let lastFulfilledTotal: null | number = null;
  let fulfilledSession = 0;

  function noteFulfilledTotal(total: number): void {
    if (!Number.isFinite(total)) return;
    if (lastFulfilledTotal !== null && total > lastFulfilledTotal) fulfilledSession += total - lastFulfilledTotal;
    lastFulfilledTotal = total;
  }

  function fulfilledThisSession(): number {
    return fulfilledSession;
  }

  /** The feed as the board paints it: NEWEST FIRST — the answer to "what just happened" is the top line. */
  function feed(limit = MAX_EVENTS): ActivityEvent[] {
    return events.slice(-limit).reverse();
  }

  /** Drop everything — deactivation, a root switch (another project's history is not this one's),
   *  and a clean slate for tests. */
  function reset(at?: string): void {
    events = [];
    phases.clear();
    seenWorkLog.clear();
    foldedTasks.clear();
    sessionStart = at ?? new Date().toISOString();
    seq = 0;
    lastDoneTotal = null;
    doneSession = 0;
    lastFulfilledTotal = null;
    fulfilledSession = 0;
  }

  return {
    record,
    foldWorkLog,
    noteDoneTotal,
    doneThisSession,
    noteFulfilledTotal,
    fulfilledThisSession,
    feed,
    reset,
  };
}
