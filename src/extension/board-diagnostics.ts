/**
 * WHY THE BOARD SHOWS WHAT IT SHOWS, IN ONE LINE PER CHANGE.
 *
 * A snapshot is built several times a second, so logging every read would bury the one that
 * matters. What is worth a line is a CHANGE OF KIND: the tracker folder appearing or going away,
 * the read starting or stopping to answer, an error arriving or clearing, and — the report this
 * exists for — the board flipping between "holds work" and "holds nothing".
 *
 * Pure on purpose: it takes the facts and the previous facts and returns the line, so the rule
 * about when a read is worth recording can be asserted without an extension host.
 */
export interface BoardReadFacts {
  /** The folder the board is pointed at — the picker's answer, not the workspace folder. */
  root: string;
  /** Whether that folder holds a `.guide/`. False means the read was never attempted. */
  hasTracker: boolean;
  /** Whether the tracker answered at all: `counts === null` is "not read", never zero. */
  connected: boolean;
  error: null | string;
  tasks: number;
  questions: number;
  /**
   * WHICH STORE ANSWERED — `daemon:27184/agent` or `mem`, plus the root it was resolved for. A
   * board of zeros over a tracker holding work has always turned out to be a connection pointed
   * somewhere else (a namespace shared with another project, a daemon adopted from a different
   * store, an in-memory engine with a test fixture in it), and the read itself cannot tell: every
   * query succeeds and answers with nothing. So the identity travels with the facts, and a change
   * of it is worth a line on its own.
   */
  connection: string;
  /** Unfinished tasks per the TALLY — the one number derived from a different query than `tasks`,
   *  so a disagreement between the two is itself evidence. `null` when nothing was read. */
  remaining: null | number;
  done: null | number;
}

/** "Nothing at all" — the shape the user reported. Both lists empty AND the tally agreeing. */
function isEmpty(f: BoardReadFacts): boolean {
  return f.tasks === 0 && f.questions === 0 && (f.remaining ?? 0) === 0;
}

function describe(f: BoardReadFacts): string {
  return (
    `root=${f.root} tracker=${f.hasTracker ? 'yes' : 'no'} ` +
    `connected=${f.connected ? 'yes' : 'no'} store=${f.connection} ` +
    `tasks=${f.tasks} questions=${f.questions} ` +
    `remaining=${f.remaining ?? '-'} done=${f.done ?? '-'} error=${f.error ?? 'none'}`
  );
}

/**
 * The line to log for this read, or null when this read says nothing the last one did not.
 */
export function boardReadDelta(prev: BoardReadFacts | null, next: BoardReadFacts): null | string {
  const changed =
    prev === null ||
    prev.root !== next.root ||
    prev.hasTracker !== next.hasTracker ||
    prev.connected !== next.connected ||
    prev.error !== next.error ||
    // A store that changed under a board is the whole failure mode this line exists for.
    prev.connection !== next.connection ||
    isEmpty(prev) !== isEmpty(next);
  if (!changed) return null;
  const head = `BOARD ${describe(next)}`;
  if (prev === null) return `${head} (first read)`;
  // The transition is the whole point of the line: "0 tasks" is only alarming next to what it was.
  if (!isEmpty(prev) && isEmpty(next))
    return `${head} — WENT EMPTY (was tasks=${prev.tasks} questions=${prev.questions} remaining=${prev.remaining ?? '-'})`;
  if (isEmpty(prev) && !isEmpty(next)) return `${head} — came back`;
  return head;
}

/**
 * WHAT A READER WAS ACTUALLY SENT — the other half of the story `boardReadDelta` tells.
 *
 * That one records what the HOST read. This one records what left the host for one webview, and
 * the two together separate the only two ways the board can go blank in front of the user: a read
 * that came back empty (a `BOARD … WENT EMPTY` line with no `FRAME` beside it), or a healthy read
 * that reached the reader as a frame emptying its list (a `FRAME … tasks=0` with no `BOARD` line).
 * Without this the failure had to be guessed at from the outside, which is where two evenings went.
 *
 * As quiet as the other: a patch that does not touch the task list says nothing, and the live
 * subscription produces those by the hundred.
 */
export function frameDelta(
  reader: string,
  prevTasks: null | number,
  frame: { type: string; version?: number; payload?: { tasks: unknown[] }; delta?: unknown },
): { line: null | string; tasks: null | number } {
  const v = frame.version ?? 0;
  if (frame.type === 'snapshot') {
    const tasks = frame.payload?.tasks.length ?? 0;
    return { line: `FRAME ${reader} whole board v=${v} tasks=${tasks}`, tasks };
  }
  if (frame.type !== 'patch') return { line: null, tasks: prevTasks };
  const order = (frame.delta as undefined | { tasks?: { order: string[] } })?.tasks?.order;
  // A patch that carries no task list leaves the reader's list exactly as it was.
  if (!order) return { line: null, tasks: prevTasks };
  if (order.length === prevTasks) return { line: null, tasks: prevTasks };
  const head = `FRAME ${reader} patch v=${v} tasks=${order.length}`;
  return {
    line: prevTasks === null ? head : `${head} (was ${prevTasks})`,
    tasks: order.length,
  };
}
