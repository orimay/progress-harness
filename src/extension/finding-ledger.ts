import type { WorkerRole } from '../shared/protocol.ts';

/**
 * Which supervisor findings this window has already filed. Keyed on the TASK, because a judge
 * asked about the same run again words the same complaint differently every time — keying on the
 * text let ~100 rulings on one task file 62 findings in a day (2026-09-26, task
 * aaajausn95c0kcauaa2e). A finding with no task is keyed on its lane and normalised text.
 *
 * Lives on the folder session, NOT in the per-run supervision records: those are cleared when a run
 * ends, and a loop is exactly a sequence of runs.
 */
export class FindingLedger {
  private readonly filed = new Set<string>();

  /** True the first time this subject is seen — the caller files it. False means already on file. */
  claim(lane: WorkerRole, taskId: string | undefined, text: string): boolean {
    const key = taskId ?? `${lane}:${text.trim().replace(/\s+/g, ' ').toLowerCase()}`;
    if (this.filed.has(key)) return false;
    this.filed.add(key);
    return true;
  }
}
