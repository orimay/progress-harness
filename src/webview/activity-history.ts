import { ref } from 'vue';
import type { ActivityEvent, HostMessage } from '../shared/protocol.ts';
import { sendTracked } from './bridge.ts';

/**
 * THE PAST HALF OF THE ACTIVITY LOG, as the dialog reads it.
 *
 * The board snapshot carries THIS WINDOW's feed and nothing older: it starts empty when the window
 * opens and holds 300 lines (see `extension/activity.ts`). Everything before that is read one page
 * at a time out of the tracker's own `work_log` — `loadActivityHistory` out, an `activityHistory`
 * frame back — and held here, the same division `attachment-media.ts` makes for a file's bytes and
 * for the same reason: the snapshot is re-sent on every tracker change.
 *
 * A module-level store rather than component state so a dialog that is closed and reopened is a
 * deliberate re-read (see `openActivityHistory`) rather than an accident of unmounting.
 */

/**
 * `reachedEnd` is a state and not an empty list on purpose: "nothing more was found" and "nothing
 * more has been asked for yet" look identical otherwise, and only one of them means the scroll
 * loader should stop firing.
 */
export type HistoryStatus = 'failed' | 'idle' | 'loading' | 'reachedEnd';

const history = ref<ActivityEvent[]>([]);
const status = ref<HistoryStatus>('idle');
const failure = ref<null | string>(null);

/** The pages read so far, newest first. */
export const activityHistory = history;
/** Where the loader is: waiting, reading, out of history, or stopped by a refusal. */
export const activityHistoryStatus = status;
/** Why it stopped, when `status` is `failed` — the host's own sentence, not a paraphrase. */
export const activityHistoryFailure = failure;

/**
 * ONE LIST OUT OF THE TWO SOURCES, newest first.
 *
 * Deduplicated because the two halves read the SAME `work_log`: a line written a minute ago is in
 * this window's feed and also in the history the tracker holds, and paging is only ever asked for
 * strictly below what is on screen — but a page that crosses the boundary must not paint the line
 * twice. The key is everything that makes a line what it is; two genuinely identical entries logged
 * at the same instant on the same task are one event however many times they were read.
 */
export function mergeActivity(
  session: readonly ActivityEvent[],
  past: readonly ActivityEvent[],
): ActivityEvent[] {
  const seen = new Set<string>();
  const out: ActivityEvent[] = [];
  for (const e of [...session, ...past]) {
    const key = `${e.taskId ?? ''}|${e.kind}|${stamp(e.at)}|${e.text}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(e);
  }
  return out.sort((a, b) => stamp(b.at).localeCompare(stamp(a.at)));
}

/** The stamp of the OLDEST line on screen — the cursor the next page is asked for below. */
export function oldestStamp(events: readonly ActivityEvent[]): string | undefined {
  let oldest: string | undefined;
  for (const e of events) if (oldest === undefined || stamp(e.at) < stamp(oldest)) oldest = e.at;
  return oldest;
}

/**
 * THE DIALOG OPENED: throw away the previous reading and ask for the newest page.
 *
 * A re-read rather than a resume, because a window left open for a day would otherwise page
 * through a history frozen at the moment it was first looked at. The host rebuilds its own
 * read-through cache on exactly this request (a page with no cursor).
 */
export function openActivityHistory(): void {
  history.value = [];
  failure.value = null;
  request(undefined);
}

/**
 * THE READER SCROLLED TO THE BOTTOM: one page further into the past than `before`.
 *
 * A no-op while a page is already in flight, once the host has said there is no more, and after a
 * refusal — a scroll event fires many times per flick, and a failed read is not something another
 * scroll fixes.
 */
export function loadOlderActivity(before: string | undefined): void {
  if (status.value !== 'idle') return;
  // Only the dialog opening may ask without a cursor; anything else would re-read the newest page
  // and page over the same lines forever.
  if (before === undefined && history.value.length > 0) return;
  request(before);
}

/** Feed every host frame here. Only an `activityHistory` is taken. */
export function acceptActivityHistory(frame: HostMessage): boolean {
  if (frame.type !== 'activityHistory') return false;
  history.value = [...history.value, ...frame.events];
  status.value = frame.more ? 'idle' : 'reachedEnd';
  return true;
}

/** Test seam: back to a dialog that has read nothing. */
export function resetActivityHistory(): void {
  history.value = [];
  status.value = 'idle';
  failure.value = null;
}

function request(before: string | undefined): void {
  status.value = 'loading';
  void sendTracked({ type: 'loadActivityHistory', before }).catch((err: unknown) => {
    status.value = 'failed';
    failure.value = err instanceof Error ? err.message : String(err);
  });
}

/** Stamps come from several writers; only the instant matters, so they are compared normalised. */
function stamp(at: string): string {
  const parsed = Date.parse(at);
  return Number.isNaN(parsed) ? at : new Date(parsed).toISOString();
}
