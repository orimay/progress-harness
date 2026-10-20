/**
 * THE ACTIVITY LOG FURTHER BACK THAN THIS WINDOW — what the dialog's scroll loader reads.
 *
 * USER, 2026-09-22: _"who needs this wall shown by default? a dialog may reveal with scroll loader
 * the log, now to past"_. The second half is the hard half. The feed in `activity.ts` is a SESSION
 * buffer: it starts empty when the window opens, holds 300 lines, and `foldWorkLog` deliberately
 * refuses anything stamped before `sessionStart`. Paging it would have reached nothing that is not
 * already on screen.
 *
 * So the past is read from where it actually lives — the tracker's own `work_log`, the append-only
 * record every worker writes its `progress` / `[finding]` / `[decision]` lines to. That is the SAME
 * source `foldWorkLog` reads for the live half, so this is not a second source of truth; it is the
 * same one, read over every task instead of only the live ones and without the session cut-off.
 *
 * WHY IT IS NOT ON THE SNAPSHOT. `BoardSnapshot.activity` is re-sent on every tracker change, so
 * anything on it is paid for continuously. History is paid for once, by a reader who opened the
 * dialog, and travels as its own frame — the same division `loadAttachment` makes for a file's
 * bytes.
 *
 * WHY THE WHOLE THING IS READ AT ONCE AND PAGED IN MEMORY. The alternative — a query per page,
 * ordered by `updated_at` — cannot keep time order: a task touched today can carry a line from last
 * week, so a later page holds lines NEWER than an earlier page's oldest, and the merge drops them.
 * One bounded read (`HISTORY_TASK_CAP` tasks, two fields each, no embeddings and no bytes), sorted
 * once, gives a strictly ordered walk into the past. It is rebuilt whenever a reader opens the
 * dialog again, so it is a read-through cache and never a stored copy.
 */
import type { ActivityEvent } from '../shared/protocol.ts';
import { parseEntry } from './activity.ts';

/** One task's log, exactly as the tracker stores it — the shape `foldWorkLog` also takes. */
export interface WorkLogRow {
  taskId: string;
  entries: string[];
}

/** How many lines one page of history carries. A scroll reaches the end of one in a flick. */
export const HISTORY_PAGE = 60;

/**
 * How many TASKS the one history read covers, most recently touched first. A bound, not a page
 * size: the tracker this runs against holds thousands of finished rows, and the read walks them to
 * build the whole ordered list in one go. Reaching past it is not supported and the dialog says so
 * (`more: false`) rather than pretending the log simply ends there.
 */
export const HISTORY_TASK_CAP = 2000;

/**
 * Every work-log line as a feed entry, NEWEST FIRST.
 *
 * Stamps are normalised to ISO so the `before` cursor can be compared as a string — the entries
 * come from several writers and only the instant matters, not how each one spelled it.
 *
 * AN UNSTAMPED LINE inherits the stamp of the last stamped line ABOVE it in the same task's log,
 * which is its true lower bound: `work_log` is append-only, so it was written no earlier. One with
 * nothing above it is dropped — a line that cannot be placed in time cannot be paged into a
 * time-ordered walk, and guessing a place for it would put words in a worker's mouth at an hour it
 * never spoke.
 */
export function historyEvents(rows: WorkLogRow[]): ActivityEvent[] {
  const out: ActivityEvent[] = [];
  for (const row of rows) {
    let last: null | string = null;
    row.entries.forEach((entry, i) => {
      const parsed = parseEntry(entry);
      const at = parsed.at ? new Date(parsed.at).toISOString() : last;
      if (!at) return;
      last = at;
      if (!parsed.text) return;
      out.push({
        id: `h${row.taskId}-${i}`,
        at,
        kind: parsed.kind,
        text: parsed.text,
        lane: parsed.lane,
        taskId: row.taskId,
      });
    });
  }
  return out.sort((a, b) => b.at.localeCompare(a.at) || a.id.localeCompare(b.id));
}

/**
 * ONE PAGE OLDER THAN `before`, off an already-sorted list.
 *
 * `before` is the oldest line the reader already has, so the page starts strictly below it — a
 * page that re-sent the boundary line would make the dialog paint it twice or, worse, loop on it
 * forever. Omitted `before` means the first page: the newest history there is.
 */
export function historyPage(
  all: readonly ActivityEvent[],
  before: string | undefined,
  limit = HISTORY_PAGE,
): { events: ActivityEvent[]; more: boolean } {
  const cut = before ? new Date(before).toISOString() : null;
  const older = cut === null ? all : all.filter(e => e.at < cut);
  return { events: older.slice(0, limit), more: older.length > limit };
}

/** The one read of the tracker, held between pages. Null = nothing read yet, or reopened since. */
let loaded: null | Promise<ActivityEvent[]> = null;

/**
 * Serve one page, reading the tracker at most once per time the dialog is opened.
 *
 * A request with NO `before` is the dialog opening, and it rebuilds: a window left open for a day
 * would otherwise page through a history frozen at the moment it was first looked at. Every
 * request that names a cursor is a scroll within the same reading and reuses what was read.
 */
export async function activityHistoryPage(
  read: () => Promise<WorkLogRow[]>,
  before?: string,
  limit = HISTORY_PAGE,
): Promise<{ events: ActivityEvent[]; more: boolean }> {
  if (!before) loaded = null;
  loaded ??= read().then(historyEvents);
  try {
    return historyPage(await loaded, before, limit);
  } catch (err) {
    // A failed read must not be cached as "the history is empty": the next scroll should try again,
    // and the refusal itself travels to the reader through the intent's own failure channel.
    loaded = null;
    throw err;
  }
}

/** Drop what was read — deactivation, and a root switch, where another folder's log is not this
 *  one's. The sibling of `resetActivity`, and called in the same places. */
export function resetActivityHistory(): void {
  loaded = null;
}
