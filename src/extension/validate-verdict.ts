import type { TaskRecord } from '../tracker/db/schema.ts';

/** One check or gap is cut here, so a verdict stays one readable log line. */
const PART_MAX = 160;

const cut = (text: string): string => (text.length > PART_MAX ? `${text.slice(0, PART_MAX - 1)}…` : text);

/**
 * What a validator decided, read from the task row after its run — the line the validate lane logs.
 * USER, 2026-10-27 (msg 7veczs8r): the lane's log said only "validate worker on X" and then
 * "dropped X — it is done now", so it read as a lane that checks nothing. The verdict and the
 * per-criterion checks behind it are on the row; this says them.
 */
export function describeVerdict(
  task: null | (Pick<TaskRecord, 'state'> & Partial<Pick<TaskRecord, 'validated_acs' | 'ac_checks' | 'verdict_request'>> & {
    ac_gaps?: { ac: number; gap: string }[];
  }),
): string {
  if (!task) return 'task is gone — no verdict to read';
  if (task.state === 'validating') return 'no verdict filed — the task is still awaiting validation';
  if (task.state === 'done') {
    // The validator's completion writes its checks to `ac_checks`; `validated_acs` holds only its
    // mid-run records. No checks at all is no verdict (msg flxnk7bcrb63stgncy27): read as a rejection.
    const checks = task.validated_acs?.length ? task.validated_acs : (task.ac_checks ?? []);
    if (checks.length === 0) return 'rejected — done with no per-criterion checks recorded, so nothing was validated';
    const asked = task.verdict_request ? `request: ${cut(task.verdict_request)} · ` : '';
    return `approved (done) — ${asked}re-checked ${checks.length}: ${checks
      .map(c => `AC${c.ac} ${cut(c.checked)} → ${cut(c.result)}`)
      .join(' · ')}`;
  }
  const gaps = task.ac_gaps ?? [];
  if (gaps.length > 0)
    return `sent back (${task.state}) — ${gaps.length} unmet: ${gaps.map(g => `AC${g.ac} ${cut(g.gap)}`).join(' · ')}`;
  return `left it "${task.state}"`;
}
