/**
 * WORK-LOG ENTRIES NOBODY READS FOR CONTENT.
 *
 * User, 2026-10-27: "some log messages are not useful for agents. when they re-read the history,
 * they must only see what is useful." Measured on the live tracker (4623 entries): ~290
 * `[moment ...]` lines acknowledging rules were shown, ~95 `[harness] Background command still
 * running` heartbeats. Neither says what was done, found or decided. They stay in `work_log` (the
 * supervisor reads the last stamp as a liveness beat); only the readers' views drop them.
 */
const ROUTINE = /^\[moment (start|progress|end)\]|^\[harness\] Background command still running\b/;

/** The entry's text after its `[<ISO stamp>]` and `[task|triage|validator]` marks. */
function body(entry: string): string {
  return entry
    .trim()
    .replace(/^\[\d{4}-\d\d-\d\dT[^\]]*\]\s*/, '')
    .replace(/^\[(task|triage|validator)\]\s*/, '');
}

export function isRoutineLogEntry(entry: string): boolean {
  return ROUTINE.test(body(entry));
}

/** The entries worth reading, and how many routine ones were left out. */
export function usefulLog(log: readonly string[]): { kept: string[]; hidden: number } {
  const kept = log.filter(e => !isRoutineLogEntry(e));
  return { kept, hidden: log.length - kept.length };
}

/** The one line that says routine entries were left out — empty when none were. */
export function hiddenLogLine(hidden: number): string {
  return hidden === 0
    ? ''
    : `(${hidden} routine entr${hidden === 1 ? 'y' : 'ies'} hidden: rule acknowledgements, background-command heartbeats)`;
}
