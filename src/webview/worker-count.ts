/**
 * HOW MANY WORKERS ARE RUNNING — asked once, answered once.
 *
 * The Right Now panel used to count workers two ways at the same time. The status line counted the
 * agent rows THIS window holds (`agents.filter(a => a.alive)`), while the pause and stop buttons
 * counted `lane.workersAlive`, the registry's pid-verified claims — which include the workers other
 * windows left running against the same tracker. With one foreign worker alive the panel said
 * "1 worker is running" directly above "Pause — let all 2 finish" and "Stop 2 workers now" (user
 * report, 2026-09-18). Both numbers were true about different sets, and neither said so.
 *
 * The registry is the authority for HOW MANY PROCESSES exist, because it is what the stop button
 * actually signals. The agent rows are still consulted for the workers of this window: they come
 * from this host's own lifecycle events, so they can know about a worker a registry read missed,
 * and a green row under "nothing is running" is the same disagreement the other way round.
 */
export interface WorkerTally {
  /** Workers another extension host left running against this tracker. */
  foreign: number;
  /** Workers this window's lanes are holding. */
  here: number;
  /** Everything alive against this tracker — what "Stop workers now" is aimed at. */
  total: number;
}

export function workerTally(input: {
  foreignWorkers?: number;
  rowsAlive: number;
  workersAlive?: number;
}): WorkerTally {
  const foreign = Math.max(0, input.foreignWorkers ?? 0);
  const claimed = Math.max(0, input.workersAlive ?? 0);
  const here = Math.max(claimed - foreign, input.rowsAlive);
  return { foreign, here, total: here + foreign };
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;

/**
 * The status line's sentence. When some of the workers are not this window's, it SAYS SO in the
 * same breath as the number — that is the whole point of counting them together.
 */
export function workersRunningText(tally: WorkerTally): string {
  if (tally.foreign === 0)
    return tally.here === 1 ? '1 worker is running' : `${tally.here} workers are running`;
  if (tally.here === 0)
    return `${plural(tally.foreign, 'worker')} running in another session — none here`;
  return `${plural(tally.total, 'worker')} running — ${tally.here} here, ${tally.foreign} in another session`;
}

/** The folder's own name — a path's last segment, whichever separator it uses. */
function folderName(dir: string): string {
  return dir.split(/[\\/]/).filter(Boolean).pop() ?? dir;
}

/**
 * WORKERS LEFT RUNNING IN ANOTHER FOLDER — the board was switched away from them and they kept
 * going. This folder's controls cannot stop them, so what is offered is the folder: opening it is
 * where they can be watched, and stopped if that is still wanted.
 */
export function elsewhereCopy(group: { dir: string; workers: number }): {
  text: string;
  label: string;
  title: string;
} {
  const name = folderName(group.dir);
  const them = group.workers === 1 ? 'it' : 'them';
  return {
    text: `${plural(group.workers, 'worker')} still running in ${name}`,
    label: `Open ${name}`,
    title: `Switch this board to ${group.dir}, where ${group.workers === 1 ? 'that worker is' : 'those workers are'} running, to watch ${them} or stop ${them} from there. Nothing here stops ${them}.`,
  };
}
