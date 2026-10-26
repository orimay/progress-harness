/**
 * THE NETWORK WAS DOWN — and the harness used to read the run it killed as an empty one.
 *
 * A worker CLI that cannot reach its model API exits within seconds on a connection error, before
 * (or in the middle of) its work. Its footprint is that of a worker that did nothing, so it went to
 * the judge, which wrote handoffs and parked questions on tasks nobody had touched — once per
 * retry, for as long as the outage lasted.
 *
 * NOT AN ATTEMPT, NEVER JUDGED, NOTHING WRITTEN. The lane answers `crashed`: it waits
 * `SERVER_ERROR_WAIT_MS.retry` and serves the same subject again, without counting a dispatch. The
 * run's work stays on the tracker (which is local), so the retry resumes from its log.
 *
 * NO STREAK CAP. Unlike a server error or a 529, an outage is not something retrying makes worse
 * or that a ruling can fix: it ends by itself, and the first run that gets through is the resume.
 *
 * ONE HOST-WIDE FLAG, said on change only. The internet is down for every lane and every folder
 * at once, so `offlineSince()` is what the board paints; the log and the feed get one line when it
 * goes down and one when it comes back, not one per retry.
 */

/**
 * The CLI's own error line, never a worker's prose — the same three forms the other readers use:
 * a JSON error/result event, a `level=ERROR` log line, or a line starting `Error:` /
 * `API Error:`. A worker that only QUOTES the words mid-sentence is not offline.
 */
const NETWORK_LINE = new RegExp(
  String.raw`^(?:.*"type"\s*:\s*"error".*|.*"is_error"\s*:\s*true.*|.*\blevel=ERROR\b.*|\s*(?:API )?Error:?\s.*)` +
    String.raw`(?:Connection error|Unable to connect|getaddrinfo|ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ECONNRESET|ENETUNREACH|EHOSTUNREACH|ETIMEDOUT|fetch failed|socket hang up|Request timed out).*$`,
  'm',
);

/** Did this run die on the network? `claude -p` prints the error as its result on stdout and on
 *  stderr; opencode on stdout with `--format json`, on stderr without it. */
export function runNetworkDown(result: { stdoutTail: string; ended?: string }): boolean {
  return NETWORK_LINE.test(`${result.stdoutTail}\n${result.ended ?? ''}`);
}

let since: number | undefined;

/** When the network was first seen down, or `undefined` while runs get through. */
export function offlineSince(): number | undefined {
  return since;
}

/**
 * Read one finished run. `down`: the network just went (first failed run). `up`: a run got
 * through after an outage. `undefined`: no change. `offline` is whether this run died on it.
 */
export function readNetwork(
  result: { stdoutTail: string; ended?: string },
  now = Date.now(),
): { offline: boolean; change?: 'down' | 'up' } {
  const offline = runNetworkDown(result);
  if (offline && since === undefined) {
    since = now;
    return { offline, change: 'down' };
  }
  if (!offline && since !== undefined) {
    since = undefined;
    return { offline, change: 'up' };
  }
  return { offline };
}

/** One sentence for the log and the activity feed, on a change. */
export function networkLine(change: 'down' | 'up', lane: string, downFor?: number): string {
  if (change === 'down') {
    return (
      `OFFLINE: the ${lane} run died on a network error — the model API cannot be reached. ` +
      'Not an attempt and not judged, nothing is written on the task: every lane retries by itself until the network is back.'
    );
  }
  const took = downFor === undefined ? '' : ` after ${Math.max(1, Math.round(downFor / 1000))}s offline`;
  return `ONLINE again${took}: a ${lane} run got through, the lanes carry on from each task's work log.`;
}
