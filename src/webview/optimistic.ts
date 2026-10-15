import {
  type BoardResolvedFinding,
  type BoardSnapshot,
  type BoardTask,
  type EffortLevel,
  LanePhase,
  type LaneChain,
  type LaneRole,
  type LaneStep,
  type WebviewIntentBody,
  type WorkerRole,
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

/**
 * The list sorts by the router's `serveIndex` BEFORE `rank` (`sortTasksForList`), and a real board
 * ships one on every served row — so a move that only changed `rank` painted nothing until the host
 * answered, and the next press was computed against the old order (msg:v03zziaoq96mvkpim40o: "3
 * moved, but 2 has not"). The row takes a midpoint beside its anchor; the host's snapshot renumbers
 * them. An anchor the router does not serve leaves the row unserved too, so `rank` orders the two.
 */
function placedServeIndex(
  tasks: readonly { id: string; serveIndex?: number }[],
  taskId: string,
  anchorId: string,
  side: 'after' | 'before',
): number | undefined {
  const at = tasks.find(t => t.id === anchorId)?.serveIndex;
  if (at === undefined) return undefined;
  const others = tasks.filter(t => t.id !== taskId && t.serveIndex !== undefined).map(t => t.serveIndex!);
  if (side === 'before') {
    const prev = Math.max(...others.filter(i => i < at), at - 1);
    return (prev + at) / 2;
  }
  const next = Math.min(...others.filter(i => i > at), at + 1);
  return (at + next) / 2;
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
    const serveIndex = placedServeIndex(snapshot.tasks, intent.taskId, anchorId, side);
    return {
      ...snapshot,
      tasks: snapshot.tasks.map(t => {
        if (t.id === intent.taskId) return { ...t, rank: placed.rank, serveIndex };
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
 * Approving or dismissing moves the finding — waiting or held — from the undecided list to the
 * decided one — the host does the same to the same row, and the badge moves with it.
 */
function decideFindingOp(findingId: string, state: BoardResolvedFinding['state']): Optimistic {
  return snapshot => {
    const decided = (snapshot.findings ?? []).find(f => f.id === findingId);
    if (!decided) return snapshot;
    const { held: _held, ...finding } = decided;
    return {
      ...snapshot,
      findings: snapshot.findings.filter(f => f.id !== findingId),
      resolvedFindings: [
        {
          ...finding,
          state,
          resolvedAt: new Date().toISOString(),
          ...(state === 'approved' ? { reversible: true } : {}),
        },
        ...(snapshot.resolvedFindings ?? []),
      ],
    };
  };
}

/** Taking an approval back moves the finding from the decided list to the waiting one, in the
 *  order the host reads it (oldest first). */
function disapproveFindingOp(findingId: string): Optimistic {
  return snapshot => {
    const approved = (snapshot.resolvedFindings ?? []).find(f => f.id === findingId);
    if (!approved?.reversible) return snapshot;
    const { state: _s, resolvedAt: _r, reason: _why, reversible: _rev, ...finding } = approved;
    return {
      ...snapshot,
      findings: [...snapshot.findings, finding].sort((a, b) =>
        (a.foundAt ?? '').localeCompare(b.foundAt ?? ''),
      ),
      resolvedFindings: snapshot.resolvedFindings?.filter(f => f.id !== findingId),
    };
  };
}

/** Hold and release flip the card in place. */
function holdFindingOp(findingId: string, held: boolean): Optimistic {
  return snapshot => ({
    ...snapshot,
    findings: snapshot.findings.map(f => {
      if (f.id !== findingId) return f;
      const { held: _held, ...rest } = f;
      return held ? { ...rest, held: true } : rest;
    }),
  });
}

/** An edit repaints the card's words and context in place. */
function editFindingOp(findingId: string, text: string, note: string): Optimistic {
  return snapshot => ({
    ...snapshot,
    findings: snapshot.findings.map(f => {
      if (f.id !== findingId) return f;
      const { note: _note, ...rest } = f;
      return { ...rest, text: text.trim(), ...(note.trim() ? { note: note.trim() } : {}) };
    }),
  });
}

/** The switch and the policy paint as set. Nothing to paint over a board that has not read them. */
function findingSettingsOp(
  change: Partial<NonNullable<BoardSnapshot['findingSettings']>>,
): Optimistic {
  return snapshot =>
    snapshot.findingSettings
      ? { ...snapshot, findingSettings: { ...snapshot.findingSettings, ...change } }
      : snapshot;
}

/**
 * Answering closes the question's time in the OPEN queue — the card's whole point, and the only
 * thing the intent is guaranteed to do: the words are recorded, the question is not open any more.
 * It is removed ONLY from `snapshot.questions` (what the Questions tab draws); the task's own list
 * (`BoardTask.questions`) keeps it, answered, exactly where `TaskRow.vue` means it to stay — the
 * one place an answer remains readable on the board. Painting the task's state over too would be a
 * guess at what the tracker derives from the unanswered count; this is not a guess.
 */
function answerQuestionOp(questionId: string): Optimistic {
  return snapshot => ({
    ...snapshot,
    questions: snapshot.questions.filter(q => q.id !== questionId),
  });
}

/**
 * Settings writes: the host stores them and sends the whole board back, which is a full rebuild
 * for a change the webview can already describe exactly. `dev` absent means the board has not been
 * read yet, and then there is nothing to change optimistically either.
 */
function setLaneStepOp(
  intent: Extract<WebviewIntentBody, { type: 'setLaneStep' }>,
): Optimistic {
  return snapshot => {
    if (!snapshot.dev) return snapshot;
    const steps = [...(snapshot.dev.laneChains.find(c => c.role === intent.role)?.steps ?? [])];
    if (intent.index < 0 || intent.index > steps.length) return snapshot;
    const prev = steps[intent.index];
    const profile = intent.profile ?? prev?.profile ?? '';
    const step: LaneStep = {
      profile,
      model: intent.model ?? (profile === prev?.profile ? prev.model : ''),
      ...(intent.effort ?? (profile === prev?.profile ? prev?.effort : undefined)
        ? { effort: (intent.effort ?? prev?.effort) as EffortLevel }
        : {}),
      ...(intent.off ?? prev?.off ? { off: true } : {}),
    };
    // The host refuses a step with no model, so painting one here would show a row that the next
    // snapshot silently takes away.
    if (!step.profile || !step.model) return snapshot;
    steps[intent.index] = step;
    return { ...snapshot, dev: { ...snapshot.dev, laneChains: withLaneSteps(snapshot.dev.laneChains, intent.role, steps) } };
  };
}

function removeLaneStepOp(role: LaneRole, index: number): Optimistic {
  return snapshot => {
    if (!snapshot.dev) return snapshot;
    const steps = snapshot.dev.laneChains.find(c => c.role === role)?.steps ?? [];
    if (index < 0 || index >= steps.length) return snapshot;
    return {
      ...snapshot,
      dev: {
        ...snapshot.dev,
        laneChains: withLaneSteps(
          snapshot.dev.laneChains,
          role,
          steps.filter((_, i) => i !== index),
        ),
      },
    };
  };
}

function moveLaneStepOp(role: LaneRole, from: number, to: number): Optimistic {
  return snapshot => {
    if (!snapshot.dev) return snapshot;
    const steps = [...(snapshot.dev.laneChains.find(c => c.role === role)?.steps ?? [])];
    if (from < 0 || from >= steps.length || to < 0 || to >= steps.length || from === to)
      return snapshot;
    const [lifted] = steps.splice(from, 1);
    steps.splice(to, 0, lifted);
    return {
      ...snapshot,
      dev: { ...snapshot.dev, laneChains: withLaneSteps(snapshot.dev.laneChains, role, steps) },
    };
  };
}

/** The chains with one lane's steps replaced, the lane's own entry created if it had none. */
function withLaneSteps(chains: LaneChain[], role: LaneRole, steps: LaneStep[]): LaneChain[] {
  const next = chains.map(c => (c.role === role ? { role, steps } : c));
  return next.some(c => c.role === role) ? next : [...next, { role, steps }];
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
function capturedWordsOp(root?: string): Optimistic {
  return snapshot =>
    // Only the folder the words were typed in: the count on another folder's tab stays its own.
    snapshot.counts.unprocessed === null || (root !== undefined && snapshot.root !== root)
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
  'stopTask',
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
    case 'approveFinding':
      return decideFindingOp(intent.findingId, 'approved');
    case 'dismissFinding':
      return decideFindingOp(intent.findingId, 'dismissed');
    case 'disapproveFinding':
      return disapproveFindingOp(intent.findingId);
    case 'holdFinding':
      return holdFindingOp(intent.findingId, true);
    case 'unholdFinding':
      return holdFindingOp(intent.findingId, false);
    case 'editFinding':
      return editFindingOp(intent.findingId, intent.text, intent.note);
    case 'setFindingAutoaccept':
      return findingSettingsOp({ autoaccept: intent.on });
    case 'setFindingPolicy':
      return findingSettingsOp({ policy: intent.policy.trim() });
    case 'createTask':
      return capturedWordsOp(intent.root);
    case 'createTaskFromNote':
    case 'followUpNote':
      return capturedWordsOp();
    case 'deleteProfile':
      return deleteProfileOp(intent.name);
    case 'finishTask':
      return taskStateOp(intent.taskId, 'done', 'done');
    case 'moveTask':
      return moveTaskOp(intent);
    case 'parkAnswer':
      return answerQuestionOp(intent.questionId);
    case 'parkTask':
    case 'stopTask':
      return taskStateOp(intent.taskId, 'blocked', 'feedback');
    case 'reopenTask':
      return taskStateOp(intent.taskId, 'open', 'open');
    case 'setActiveProfile':
      return setActiveProfileOp(intent.name);
    case 'setPaused':
      return setPausedOp(intent.paused);
    case 'setLaneStep':
      return setLaneStepOp(intent);
    case 'removeLaneStep':
      return removeLaneStepOp(intent.role, intent.index);
    case 'moveLaneStep':
      return moveLaneStepOp(intent.role, intent.from, intent.to);
    default:
      return undefined;
  }
}
