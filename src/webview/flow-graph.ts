import type { BoardAgent, BoardCounts, BoardSnapshot, BoardTask } from '../shared/protocol.ts';

/**
 * THE BOARD AS THE PATH WORK TAKES — the same numbers as the counts grid, laid out as the pipeline
 * they describe.
 *
 * The grid answers "how many of each?" and nothing else: eight tiles side by side, in no particular
 * order, each a dead end. It cannot answer the question a reader actually has in front of a stalled
 * tracker — "where is the work piling up, and what moves it on?" — because the relationships
 * between those numbers are exactly what a grid of tiles throws away. A message becomes tasks, a
 * task is picked up, a worker parks a question or calls it finished, a check passes or sends it
 * back: that is a graph, and the counts are what is sitting at each of its stops.
 *
 * So this module is the graph, as DATA: every stop, every arrow between them, their positions and
 * the sentence each one carries. The component renders it and owns no vocabulary of its own, which
 * is the same split `COUNT_GROUPS` and `CountsGrid.vue` already use — and it is what lets this be
 * tested properly, because this suite does not mount components.
 *
 * It adds no numbers the board did not already have. Every stop reads a `BoardCounts` key, so an
 * unread count is `null` here exactly as it is there, and prints as "not read" rather than 0.
 */

/** Which tab a stop hands the reader to when it has no task list of its own to show. */
export type FlowTone = 'active' | 'done' | 'neutral' | 'open' | 'question';

export interface FlowStop {
  /** Stable node id AND the `BoardCounts` key it reads — the two are deliberately the same. */
  key: keyof BoardCounts;
  label: string;
  hint: string;
  title: string;
  tone: FlowTone;
  /**
   * Where the stop sits, turned into pixels by `LAYOUT`. `step` = how far along the pipeline, and
   * the pipeline runs DOWNWARDS; `branch` = 0 on the main line, 1 in the column beside it, where
   * the two places work waits (on other tasks, on you) sit next to the stage they came from.
   */
  step: number;
  branch: number;
  /** The lane whose workers sit at this stop, when one does. */
  lane?: 'task' | 'triage' | 'validate';
  /**
   * What the stop is counting. `tasks` stops can show WHICH ones (they are rows on the board);
   * `messages` stops cannot — messages are not tasks and never reach the webview — and saying so
   * is better than an empty list that reads as "none".
   */
  holds: 'messages' | 'tasks';
}

/**
 * ORDER IS THE PIPELINE, TOP TO BOTTOM: inbox → ready → being worked → checked → finished, with
 * the two places work waits on something (blocked on other tasks, parked on you) sitting BESIDE
 * the stage they came from.
 *
 * Downwards rather than across, because of where this is read. The same webview renders in the
 * activity-bar side panel, which is a few hundred pixels wide and the full height of the window: a
 * six-column pipeline there is fitted to the WIDTH and shrinks until the labels are unreadable,
 * while a tall one uses exactly the shape the panel has. Reading a list of stages downwards is
 * also what every other surface in this board already does.
 */
export const FLOW_STOPS: FlowStop[] = [
  {
    key: 'unprocessed',
    label: 'Messages to triage',
    hint: 'not yet turned into tasks',
    title:
      'Messages you sent that no triage worker has read yet. A triage worker turns each one into tasks and questions, oldest first.',
    tone: 'open',
    step: 0,
    branch: 0,
    holds: 'messages',
  },
  {
    key: 'triaging',
    label: 'Being triaged',
    hint: 'a triage worker holds them',
    title:
      'Messages a triage worker is reading right now. One message at a time, so this is 0 or 1 in normal running.',
    tone: 'active',
    step: 1,
    branch: 0,
    lane: 'triage',
    holds: 'messages',
  },
  {
    key: 'open',
    label: 'Ready to work',
    hint: 'nothing blocking them',
    title:
      'Tasks that are ready to be picked up: not finished, not waiting on an answer, and not already held by a worker. This is the queue the task lane serves from, in priority order.',
    tone: 'open',
    step: 2,
    branch: 0,
    holds: 'tasks',
  },
  {
    key: 'blocked',
    label: 'Waiting on other tasks',
    hint: 'children or blockers first',
    title:
      'Tasks that cannot be picked up yet because something else has to finish first — an unfinished task they are blocked by, or their own children (a parent is blocked by its children, always). Nothing is wrong with them and they are not waiting on you: they become ready on their own as the work under them finishes.',
    tone: 'neutral',
    step: 2,
    branch: 1,
    holds: 'tasks',
  },
  {
    key: 'active',
    label: 'Being worked on',
    hint: 'a worker holds them',
    title:
      'Tasks a worker is holding right now. One task at a time per lane, so this is 0 or 1 in normal running.',
    tone: 'active',
    step: 3,
    branch: 0,
    lane: 'task',
    holds: 'tasks',
  },
  {
    key: 'parked',
    label: 'Waiting on you',
    hint: 'blocked by a question',
    title:
      'Tasks that cannot continue until a question on them is answered. Answer them on the Questions tab and they become ready to work again — this is the only stop on the board that moves when YOU act.',
    tone: 'question',
    step: 3,
    branch: 1,
    holds: 'tasks',
  },
  {
    key: 'validating',
    label: 'Being checked',
    hint: 'finished, not verified',
    title:
      'Tasks a worker called finished that are waiting on an independent check. They are not done — if the check fails they come back as work.',
    tone: 'active',
    step: 4,
    branch: 0,
    lane: 'validate',
    holds: 'tasks',
  },
  {
    key: 'doneSession',
    label: 'Finished here',
    hint: 'since this window opened',
    title:
      'Tasks the tracker recorded as finished while this window has been open — the same stretch of time the activity feed covers. It starts again at 0 on a reload or a folder switch: it is a sign of progress, not a total.',
    tone: 'done',
    step: 5,
    branch: 0,
    holds: 'tasks',
  },
];

export interface FlowLink {
  from: keyof BoardCounts;
  to: keyof BoardCounts;
  /** The short words ON the arrow. What MOVES work along it, never a restatement of the stops. */
  label: string;
  title: string;
  /** A way back rather than a step forward — drawn dashed, because it is the exception. */
  back?: boolean;
}

export const FLOW_LINKS: FlowLink[] = [
  {
    from: 'unprocessed',
    to: 'triaging',
    label: 'triage picks up',
    title: 'A triage worker takes the oldest unread message, one at a time.',
  },
  {
    from: 'triaging',
    to: 'open',
    label: 'filed as tasks',
    title: 'Triage turns what you said into tasks (and the questions it could not answer itself).',
  },
  {
    from: 'blocked',
    to: 'open',
    label: 'blockers done',
    title:
      'A blocked task becomes ready by itself, the moment the last task it was waiting on is done.',
  },
  {
    from: 'open',
    to: 'active',
    label: 'task lane picks up',
    title: 'The task lane takes the highest-priority ready task. Nothing here needs you.',
  },
  {
    from: 'active',
    to: 'parked',
    label: 'worker asks',
    title:
      'A worker that cannot decide something on its own parks the question and puts the task down.',
  },
  {
    from: 'parked',
    to: 'open',
    label: 'you answer',
    title: 'Your answer unblocks the task and it goes back in the ready queue.',
    back: true,
  },
  {
    from: 'active',
    to: 'validating',
    label: 'worker says done',
    title: 'The task lane hands the finished task to the validate lane and moves on to the next.',
  },
  {
    from: 'validating',
    to: 'open',
    label: 'check fails',
    title: 'An independent check that does not hold sends the task back to be worked again.',
    back: true,
  },
  {
    from: 'validating',
    to: 'doneSession',
    label: 'check passes',
    title: 'The check held, and the task is finished for good.',
  },
];

/**
 * Pixel geometry. Fixed rather than auto-laid-out: the pipeline has ONE correct reading order, and
 * a force layout would re-decide it on every repaint.
 *
 * Both steps are deliberately wider than the card they move past, because the gap between cards is
 * where an ARROW'S LABEL goes: `y` at a tighter step put the words on top of the card below, and
 * `x` at a tighter one (a 28px channel) put "blockers finish" and "worker asks you" straight
 * through the side of the two cards they run between. `x` is the one sideways move there is — the
 * branch column — so the graph stays two cards and one label wide, which is what lets it be read
 * in the side panel instead of zoomed out to nothing.
 */
export const LAYOUT = { x: 256, y: 132, width: 172, height: 92 } as const;

export function stopPosition(stop: FlowStop): { x: number; y: number } {
  return { x: stop.branch * LAYOUT.x, y: stop.step * LAYOUT.y };
}

/**
 * WHICH SIDE OF A STOP AN ARROW USES, worked out from where the two stops sit.
 *
 * Every stop carries a handle on each of its four sides, so an arrow can always take the short way
 * round instead of the default one. The pipeline runs downwards, so a step forward leaves the
 * BOTTOM edge; a move out to the branch column leaves the right; a way BACK out of that column
 * returns through its left edge, and the long way back up the main line (a failed check) goes out
 * the left and comes in the left — around the pipeline rather than straight through the cards it
 * skips. Each side has a source handle and a target handle; they sit in the same place and are
 * invisible, and both are needed because a handle in Vue Flow is one or the other, not both.
 */
export function linkHandles(
  from: FlowStop,
  to: FlowStop,
): { sourceHandle: string; targetHandle: string } {
  const dstep = to.step - from.step;
  const dbranch = to.branch - from.branch;
  // Out to the branch column, at the same stage: straight across.
  if (dbranch > 0) return { sourceHandle: 'r-s', targetHandle: 'l-t' };
  // Back in from the branch column — across, or up and across.
  if (dbranch < 0) return { sourceHandle: 'l-s', targetHandle: 'r-t' };
  // Along the main line: down is the pipeline, up is the exception that goes around it.
  return dstep > 0
    ? { sourceHandle: 'b-s', targetHandle: 't-t' }
    : { sourceHandle: 'l-s', targetHandle: 'l-t' };
}

export interface FlowNodeData {
  stop: FlowStop;
  /** `null` = the tracker did not answer for this snapshot. NOT zero — see `BoardCounts`. */
  count: null | number;
  /** How many live workers are standing at this stop right now. */
  workers: number;
  /** A second figure this stop cannot be understood without, if it has one. */
  also?: string;
  /** Tasks the board is carrying that are at this stop, for the panel beside the graph. */
  tasks: BoardTask[];
}

export interface FlowNode {
  id: string;
  type: 'stop';
  position: { x: number; y: number };
  data: FlowNodeData;
  draggable: false;
  selectable: true;
}

export interface FlowEdge {
  id: string;
  source: string;
  target: string;
  /**
   * `smoothstep` for the one arrow that has to go AROUND the pipeline (a failed check, back up the
   * main line): a curve between two left-side handles bulges only a few pixels out, so the cards
   * it passed were painted straight over it and over its label. A step path leaves by `offset` and
   * comes back, which is a detour wide enough to read. Everything else is a straight run between
   * two facing handles, where the default curve IS a straight line.
   */
  type?: 'smoothstep';
  pathOptions?: { offset: number; borderRadius: number };
  /** Which side of each stop the arrow leaves from and arrives at — see `linkHandles`. */
  sourceHandle: string;
  targetHandle: string;
  label: string;
  animated: boolean;
  /**
   * DRAWN, not themed by a stylesheet: Vue Flow renders edges as SVG it owns, so the only place a
   * back edge can be made to READ as an exception is here. Dashed and grey for a way back, solid
   * for a step forward, and an arrowhead on both so the direction is never in doubt.
   */
  style: { stroke: string; strokeDasharray?: string; strokeWidth: number };
  labelStyle: { fill: string; fontSize: string };
  labelBgStyle: { fill: string };
  labelBgPadding: [number, number];
  labelBgBorderRadius: number;
  markerEnd: string;
  data: { title: string; back: boolean };
}

/** Which stop a task on the board is standing at, or null when it is at none of them. */
export function stopOfTask(task: BoardTask): null | keyof BoardCounts {
  const raw = task.stateRaw ?? task.state;
  if (raw === 'questions' || raw === 'feedback') return 'parked';
  if (raw === 'in_progress') return 'active';
  if (raw === 'validating') return 'validating';
  if (raw === 'done') return 'doneSession';
  if (raw === 'archived') return null;
  // `blocked` is a BOARD state, never a tracker one: the tracker says `open` and the board works
  // out that something is in the way. Both spellings land here.
  if (task.state === 'blocked') return 'blocked';
  return 'open';
}

export function tasksAtStop(tasks: readonly BoardTask[], key: keyof BoardCounts): BoardTask[] {
  return tasks.filter(t => stopOfTask(t) === key);
}

/** Live workers standing at each stop, by the lane the stop belongs to. */
function workersAt(stop: FlowStop, agents: readonly BoardAgent[]): number {
  if (!stop.lane) return 0;
  return agents.filter(a => a.alive && a.role === stop.lane).length;
}

export function flowNodes(snapshot: BoardSnapshot): FlowNode[] {
  return FLOW_STOPS.map(stop => ({
    id: stop.key,
    type: 'stop' as const,
    position: stopPosition(stop),
    data: {
      stop,
      count: countAt(snapshot.counts, stop.key),
      workers: workersAt(stop, snapshot.agents ?? []),
      // The questions themselves are the thing you act on, and the number of them is not the
      // number of tasks they hold still — one task can carry several.
      also:
        stop.key === 'parked' && snapshot.counts.questions !== null
          ? `${snapshot.counts.questions} question${snapshot.counts.questions === 1 ? '' : 's'} to answer`
          : undefined,
      tasks: stop.holds === 'tasks' ? tasksAtStop(snapshot.tasks ?? [], stop.key) : [],
    },
    draggable: false as const,
    selectable: true as const,
  }));
}

function countAt(counts: BoardCounts, key: keyof BoardCounts): null | number {
  const value = counts[key];
  return typeof value === 'number' ? value : null;
}

/**
 * An arrow is ANIMATED when work is actually moving along it right now — which means there is
 * something at its source AND a worker at its destination to take it. A board at rest is still,
 * so the movement on screen means something rather than being decoration.
 */
export function flowEdges(snapshot: BoardSnapshot): FlowEdge[] {
  return FLOW_LINKS.map(link => {
    const source = FLOW_STOPS.find(s => s.key === link.from);
    const target = FLOW_STOPS.find(s => s.key === link.to);
    if (!source || !target) throw new Error(`flowEdges: ${link.from} -> ${link.to} names no stop`);
    const moving =
      !link.back &&
      (countAt(snapshot.counts, link.from) ?? 0) > 0 &&
      workersAt(target, snapshot.agents ?? []) > 0;
    return {
      id: `${link.from}->${link.to}`,
      source: link.from,
      target: link.to,
      ...linkHandles(source, target),
      ...(target.branch === source.branch && target.step < source.step
        ? { type: 'smoothstep' as const, pathOptions: { offset: 32, borderRadius: 12 } }
        : {}),
      label: link.label,
      animated: moving,
      style: {
        stroke: link.back ? '#71717a' : '#52525b',
        strokeWidth: 1.5,
        ...(link.back ? { strokeDasharray: '6 4' } : {}),
      },
      labelStyle: { fill: '#a1a1aa', fontSize: '10px' },
      labelBgStyle: { fill: '#18181b' },
      labelBgPadding: [4, 2] as [number, number],
      labelBgBorderRadius: 4,
      markerEnd: 'arrowclosed',
      data: { title: link.title, back: !!link.back },
    };
  });
}

/**
 * The one sentence under the graph: how much is actually left, said in words. `remaining` is the
 * sum the stops break down, and reading it aloud is how a reader checks the graph against reality.
 */
export function flowSummary(counts: BoardCounts): string {
  // `countAt`, not `=== null`: a host older than this bundle sends a snapshot with the field
  // ABSENT, which is the same fact ("not read") wearing a different value — and the difference is
  // one the reader saw as the word "undefined" in the sentence.
  const remaining = countAt(counts, 'remaining');
  if (remaining === null) return 'The tracker did not answer for this snapshot.';
  if (remaining === 0) return 'Nothing left: every task in this folder is finished.';
  const ready = countAt(counts, 'open') ?? 0;
  const held = (countAt(counts, 'active') ?? 0) + (countAt(counts, 'validating') ?? 0);
  return (
    `${remaining} task${remaining === 1 ? '' : 's'} not finished — ` +
    `${ready} ready to pick up, ${held} in a worker's hands.`
  );
}
