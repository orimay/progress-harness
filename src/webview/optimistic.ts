import {
  type BoardSnapshot,
  type BoardTask,
  LanePhase,
  type RoleBinding,
  type WebviewIntentBody,
} from '../shared/protocol.ts';

/**
 * WHAT THE BOARD SHOWS BEFORE THE HOST HAS ANSWERED.
 *
 * Each function here is a PURE `snapshot -> snapshot`: the store folds the ones still in flight
 * over the last server snapshot, and drops one the moment its intent is acked (the host posts the
 * new snapshot BEFORE the ack — see `handleIntent` — and `postMessage` keeps that order, so by the
 * time an op is dropped its real version has already been painted; no frame snaps back).
 *
 * Only intents whose result the webview can compute CORRECTLY are here. Anything whose outcome the
 * tracker decides (triage renaming a captured task, a worker honouring a stop) stays pessimistic —
 * guessing there would paint a state the server never reaches.
 */
export type Optimistic = (snapshot: BoardSnapshot) => BoardSnapshot;

/**
 * The same midpoint rule `prioritizeTask` uses (`src/tracker/db/tasks.ts`), over the ranks the
 * board can see. It is a GUESS at a number, but the number is not what is painted — the ORDER is,
 * and inserting between the same two neighbours puts the row in the same place the server will.
 */
function placedRank(
  tasks: readonly { id: string; rank?: number }[],
  taskId: string,
  anchorId: string,
  side: 'after' | 'before',
): undefined | { anchorRank?: number; rank: number } {
  const anchor = tasks.find(t => t.id === anchorId);
  if (!anchor || anchorId === taskId) return undefined;
  const marks = tasks
    .filter(t => t.id !== taskId && t.rank !== undefined)
    .map(t => t.rank!)
    .sort((a, b) => a - b);
  const tail = marks.length === 0 ? 0 : marks[marks.length - 1] + 1;

  if (anchor.rank === undefined) {
    // An unmarked anchor gets a mark of its own, on the far side of the row being placed — exactly
    // what the tracker does, so the two rows land in the order the arrow promised.
    return side === 'before'
      ? { rank: tail, anchorRank: tail + 1 }
      : { rank: tail + 1, anchorRank: tail };
  }
  if (side === 'before') {
    const predecessors = marks.filter(r => r < anchor.rank!);
    const predecessor = predecessors[predecessors.length - 1];
    return { rank: predecessor === undefined ? anchor.rank - 1 : (predecessor + anchor.rank) / 2 };
  }
  const successor = marks.find(r => r > anchor.rank!);
  return { rank: successor === undefined ? anchor.rank + 1 : (anchor.rank + successor) / 2 };
}

function moveTaskOp(intent: {
  after?: string;
  before?: string;
  taskId: string;
}): Optimistic | undefined {
  const anchorId = intent.before ?? intent.after;
  const side = intent.before !== undefined ? 'before' : 'after';
  if (!anchorId) return undefined;
  return snapshot => {
    const placed = placedRank(snapshot.tasks, intent.taskId, anchorId, side);
    if (!placed) return snapshot;
    return {
      ...snapshot,
      tasks: snapshot.tasks.map(t => {
        if (t.id === intent.taskId) return { ...t, rank: placed.rank };
        if (t.id === anchorId && placed.anchorRank !== undefined)
          return { ...t, rank: placed.anchorRank };
        return t;
      }),
    };
  };
}

/**
 * Pausing is HOST-LOCAL state — a boolean in the extension host, not a tracker write — so there is
 * nothing for it to be refused by, and the button may swap on the click. The lane phases move with
 * it because they are derived from the same flag host-side (`laneState`), and a pill still reading
 * "working" beside a paused lane is the same disagreement the flip was meant to remove.
 */
function setPausedOp(paused: boolean): Optimistic {
  return snapshot => ({
    ...snapshot,
    lane: {
      ...snapshot.lane,
      paused,
      // A worker already running is what `finishing` means; pause never interrupts one.
      finishing: paused && (snapshot.lane.workersAlive ?? 0) > 0,
      task: paused ? LanePhase.paused : snapshot.lane.task,
      triage: paused ? LanePhase.paused : snapshot.lane.triage,
      validate: paused ? LanePhase.paused : snapshot.lane.validate,
    },
  });
}

/**
 * Acknowledging takes the row OFF the list — it is the whole visible effect of the intent, and the
 * host's own handler does the same thing to the same row. The counts move with it, because a badge
 * still carrying the row that just left reads as the click not landing.
 */
function acknowledgeNoteOp(noteId: string): Optimistic {
  return snapshot => ({ ...snapshot, notes: snapshot.notes.filter(n => n.id !== noteId) });
}

/**
 * Settings writes: the host stores them and sends the whole board back, which is a full rebuild
 * for a change the webview can already describe exactly. `dev` absent means the board has not been
 * read yet, and then there is nothing to change optimistically either.
 */
function setRoleBindingOp(
  intent: Extract<WebviewIntentBody, { type: 'setRoleBinding' }>,
): Optimistic {
  const bound: RoleBinding = {
    role: intent.role,
    profile: intent.profile,
    ...(intent.model === undefined ? {} : { model: intent.model }),
    ...(intent.effort === undefined ? {} : { effort: intent.effort }),
  };
  return snapshot => {
    if (!snapshot.dev) return snapshot;
    const others = snapshot.dev.roles.filter(r => r.role !== bound.role);
    return { ...snapshot, dev: { ...snapshot.dev, roles: [...others, bound] } };
  };
}

function setActiveProfileOp(name: string): Optimistic {
  return snapshot =>
    snapshot.dev ? { ...snapshot, dev: { ...snapshot.dev, activeProfile: name } } : snapshot;
}

function deleteProfileOp(name: string): Optimistic {
  return snapshot =>
    snapshot.dev
      ? {
          ...snapshot,
          dev: { ...snapshot.dev, profiles: snapshot.dev.profiles.filter(p => p.name !== name) },
        }
      : snapshot;
}

/**
 * A capture writes a MESSAGE for triage to read — not a task — so the only thing on the board it
 * can honestly move is the unprocessed tile, and it moves by exactly one. `null` is left alone:
 * that means the count has not been read, and inventing a 1 over an unknown is the same lie the
 * zero counts were (see `UNREAD_COUNTS`). The row the reader sees for the words themselves is the
 * capture queue's, not a fabricated task — see `capture-queue.ts`.
 *
 * Shared by EVERY door onto `capture-message`: the Tasks tab's capture box (`createTask`), and
 * both things an answered note can send — a follow-up (`followUpNote`) and work the answer leads to
 * (`createTaskFromNote`). None of them knows what triage will make of the words, and each queues
 * exactly one message, so the honest paint is the same for all three.
 */
function capturedWordsOp(): Optimistic {
  return snapshot =>
    snapshot.counts.unprocessed === null
      ? snapshot
      : {
          ...snapshot,
          counts: { ...snapshot.counts, unprocessed: snapshot.counts.unprocessed + 1 },
        };
}

/**
 * A ROW CHANGING STATE, PAINTED ON THE CONFIRM — finish, park and reopen.
 *
 * USER RULING 2026-09-24: every task button asks first, so even a move whose outcome is fully
 * predictable must not paint on the press — the user can still say no, and a row painted on the
 * press would come back on every dismissal. What the board CAN compute is all applied when the
 * host posts `confirmed` for the intent: the pill, and through `taskGroup` the heading the row
 * sits under, because the state word the tracker will store is exactly the one being sent. The op
 * is dropped by the ack (`intentSettled`) or rolled back by the refusal (`intentFailed`), and the
 * row that was confirmed but refused snaps back with the tracker's own words in the banner.
 *
 * BOTH words, because the host sends both and they are not the same word. `stateRaw` is the
 * tracker's own state and is what the grouping and the pill read (`task-order.ts` and `TaskRow.vue`
 * both take `stateRaw ?? state`); `state` is the board's compact domain, which `boardState` in the
 * host folds `feedback` down to `blocked` in. Parking therefore pairs `blocked` with `feedback` —
 * writing `feedback` into both would type-error, and writing `blocked` into both would lose the
 * word the Parked heading is chosen by.
 */
function taskStateOp(
  taskId: string,
  state: BoardTask['state'],
  stateRaw: NonNullable<BoardTask['stateRaw']>,
): Optimistic {
  return snapshot => ({
    ...snapshot,
    tasks: snapshot.tasks.map(t => (t.id === taskId ? { ...t, state, stateRaw } : t)),
  });
}

/** The confirmed task-button intents — the ones whose optimistic op waits on the host's
 *  `confirmed` frame instead of the press. Must stay the same set the host's `confirmTaskAction`
 *  sits on, or a move either paints before the user said yes or never paints at all. */
const CONFIRMED_MOVES = new Set<WebviewIntentBody['type']>([
  'finishTask',
  'parkTask',
  'reopenTask',
]);

export function confirmedMove(intent: WebviewIntentBody): boolean {
  return CONFIRMED_MOVES.has(intent.type);
}

/**
 * The optimistic version of an intent, or `undefined` for one that stays pessimistic.
 *
 * `stopWorker` / `stopWorkers` are deliberately NOT here and must not be added: a stop is a REQUEST
 * to a process that may take a while to unwind or may not honour it at all, and the board already
 * says "stopping" while the host waits for it. Painting the workers gone would be a claim the host
 * cannot keep.
 *
 * `discardTask` stays out: the host ASKS before it archives (USER RULING 2026-09-24), and even a
 * confirmed discard takes the row off a board whose groups and counts the webview does not fully
 * re-derive — the snapshot that answers the write is the honest paint there. The other three
 * confirmed moves DO paint, but only on the host's `confirmed` frame (`board-store` applies them
 * from there), never on the press.
 */
export function optimisticFor(intent: WebviewIntentBody): Optimistic | undefined {
  switch (intent.type) {
    case 'acknowledgeNote':
      return acknowledgeNoteOp(intent.noteId);
    case 'createTask':
    case 'createTaskFromNote':
    case 'followUpNote':
      return capturedWordsOp();
    case 'deleteProfile':
      return deleteProfileOp(intent.name);
    case 'finishTask':
      return taskStateOp(intent.taskId, 'done', 'done');
    case 'moveTask':
      return moveTaskOp(intent);
    case 'parkTask':
      return taskStateOp(intent.taskId, 'blocked', 'feedback');
    case 'reopenTask':
      return taskStateOp(intent.taskId, 'open', 'open');
    case 'setActiveProfile':
      return setActiveProfileOp(intent.name);
    case 'setPaused':
      return setPausedOp(intent.paused);
    case 'setRoleBinding':
      return setRoleBindingOp(intent);
    default:
      return undefined;
  }
}
