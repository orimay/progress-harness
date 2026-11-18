import type { BoardAgent, BoardCounts, BoardSnapshot, BoardTask } from '../shared/protocol.ts';

/**
 * THE BOARD AS THE PATH WORK TAKES — the numbers the old counts grid showed, laid out as the
 * pipeline they describe.
 *
 * The grid answered "how many of each?" and nothing else: eight tiles side by side, in no particular
 * order, each a dead end. It could not answer the question a reader actually has in front of a stalled
 * tracker — "where is the work piling up, and what moves it on?" — because the relationships
 * between those numbers are exactly what a grid of tiles throws away. A message becomes tasks, a
 * task is picked up, a worker parks a question or calls it finished, a check passes or sends it
 * back: that is a graph, and the counts are what is sitting at each of its stops.
 *
 * So this module is the graph, as DATA: every stop, every arrow between them, their positions and
 * the sentence each one carries. The component renders it and owns no vocabulary of its own, which
 * is what lets this be tested properly, because this suite does not mount components.
 *
 * It adds no numbers the board did not already have. Every stop reads a `BoardCounts` key, so an
 * unread count is `null` here exactly as it is there, and prints as "not read" rather than 0.
 */

/** Which tab a stop hands the reader to when it has no task list of its own to show. */
export type FlowTone = 'active' | 'blocked' | 'done' | 'neutral' | 'open' | 'question';

export interface FlowStop {
  /** Stable node id AND the `BoardCounts` key it reads — the two are deliberately the same. */
  key: FlowStopKey;
  label: string;
  hint: string;
  title: string;
  tone: FlowTone;
  /**
   * Where the stop sits, turned into pixels by `layoutFor`. `step` = how far along the pipeline,
   * and the pipeline runs DOWNWARDS; `branch` = which side of the main line the stop stands on —
   * 0 on the line itself, -1 in the column to its left, +1 in the column to its right — so the two
   * places work waits (on other tasks, on you) sit beside the stage they came from.
   *
   * A canvas too narrow for three columns folds both branches onto the right. That is the
   * LAYOUT's decision (`layoutFor`), not the stop's: the stop only says which side it prefers.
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
/**
 * `toValidate` is no tracker count: it is the `validating` rows no live validator holds — the
 * check's queue, as Ready to work is the task lane's (USER, 2026-11-14).
 */
export type FlowStopKey = keyof BoardCounts | 'toValidate' | 'weaving';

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
      'Messages a triage worker is reading right now. One message at a time, so this is 0 or 1: a later message can follow up an earlier one, so each is triaged only after the ones before it. A message that adds to an existing task is triaged here too: the worker writes it onto that task instead of filing a new one. Each running triage worker counts from its launch: a lane starts only for work.',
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
      'Tasks that cannot be picked up yet because something else has to finish first — an unfinished task they are blocked by, their own children (a parent is blocked by its children, always), a parent parked on a question, or a defer. Nothing is wrong with them and they are not waiting on you: they become ready on their own as the work under them finishes.',
    tone: 'blocked',
    step: 2,
    branch: -1,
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
    key: 'toValidate',
    label: 'Ready to check',
    hint: 'finished, waiting for the validator',
    title:
      'Tasks a worker called finished that no validator holds yet. The validate lane takes them one at a time; they are not done until a check holds.',
    tone: 'open',
    step: 4,
    branch: -1,
    holds: 'tasks',
  },
  {
    key: 'validating',
    label: 'Being checked',
    hint: 'a validator holds them',
    title:
      'Tasks a validator is checking right now. They are not done — if the check fails they come back as work.',
    tone: 'active',
    step: 4,
    branch: 0,
    lane: 'validate',
    holds: 'tasks',
  },
  {
    key: 'weaving',
    label: 'Landing',
    hint: 'passed, the weaver merges it',
    title:
      'Tasks whose check passed in their lane\'s own copy of the project, waiting for the weave lane to land the change in the real tree one at a time. A conflicting change is resolved and reviewed first. With one task lane nothing waits here.',
    tone: 'active',
    step: 5,
    branch: 0,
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
    branch: 1,
    holds: 'tasks',
  },
];

export interface FlowLink {
  from: FlowStopKey;
  to: FlowStopKey;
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
    title:
      'Triage turns what you said into tasks (and the questions it could not answer itself), or adds it to a task that already asks for it.',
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
    to: 'toValidate',
    label: 'worker says done',
    title: 'The task lane hands the finished task to the validate lane and moves on to the next.',
  },
  {
    from: 'toValidate',
    to: 'validating',
    label: 'validator picks up',
    title: 'The validate lane takes the next finished task and checks it independently.',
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
    to: 'weaving',
    label: 'check passes',
    title: 'The check held in the lane\'s own copy; the change goes to the weave lane to be landed.',
  },
  {
    from: 'weaving',
    to: 'doneSession',
    label: 'landed',
    title: 'The weaver merged the change into the real tree, and the task is finished for good.',
  },
];

/**
 * PIXEL GEOMETRY, MEASURED AGAINST THE CANVAS RATHER THAN FIXED.
 *
 * `fitView` scales the graph down until BOTH axes fit, so whichever axis runs out first decides how
 * big every card is drawn. The pipeline's HEIGHT is not negotiable — six stages, each needing room
 * under it for the arrow's label — so on a wide editor panel the height was the only constraint
 * that ever bound: the graph was fitted to it, drawn at about 0.73, and left two thirds of the
 * canvas empty down either side. No amount of padding tuning recovers those pixels, because a shape
 * narrower than the canvas cannot be made to fill it by zooming.
 *
 * So the geometry is a FUNCTION OF THE CANVAS BOX. The vertical rhythm stays a constant; the card
 * width and the number of columns are spent out of the width budget the height leaves over. The
 * reading order is still fixed — nothing here is a force layout that could re-decide it.
 */

/** One stage to the next, down the pipeline. The gap is where the arrow's label is written: at a
 * tighter step the words landed on top of the card below. */
const STEP_Y = 132;
/** The tallest a stop card gets — count, label, hint, and both extra lines. */
const CARD_H = 92;
/** The card width a panel with room buys first: narrower than this and a two-word label wraps. */
const MIN_CARD_W = 172;
/**
 * ...and the narrowest a card gets on a panel that cannot afford even that. The words stay the size
 * they are and wrap onto another line instead — cramped, but still read. A panel spends this, and
 * the tighter channel below, BEFORE it asks the reader to scroll sideways: at 132/80 two columns
 * need a 359px canvas instead of a 449px one, which is the difference between a side panel that
 * scrolls and one that does not.
 */
const TIGHT_CARD_W = 132;
/** Wider than this a card is mostly empty: the extra pixels stop buying legibility. */
const MAX_CARD_W = 320;
/** The channel between two columns, which is where the arrow BETWEEN them writes its label. At a
 * 28px channel "blockers done" and "worker asks" ran straight through the side of both cards, and
 * at 84 their background boxes still sat right up against the arrowhead and the card. */
const CHANNEL = 110;
/** The same channel on a panel that cannot afford it: still wider than the widest arrow label
 *  written in it ("blockers done" is ~70px with its background box), which is the thing it is for. */
const TIGHT_CHANNEL = 80;
/** Width left over once the cards are as wide as they are worth is spent here instead, up to this
 * — past it the arrows are long runs of nothing and the graph reads as scattered. */
const MAX_CHANNEL = 200;
/** How far past the last card the dashed way back swings, and the room its label then needs. Both
 * are GRAPH pixels: the detour is drawn in the graph's own coordinates, so what it costs the
 * canvas is this times whatever zoom the fit lands on. */
const WAY_BACK_LANE = 32;
const WAY_BACK_GUTTER = 60;
/** Breathing room, in CANVAS pixels, on the three sides nothing is drawn outside. */
const EDGE = 12;
/**
 * What the canvas keeps for itself, per axis: its 1px border plus the `p-px` hairline inside it.
 * Vue Flow fits the box it is DRAWN in, which is that much smaller than the box this arithmetic is
 * handed — measured in the browser preview, a 445px canvas reports 441px to Vue Flow, and pricing
 * the fit against the outer number put the real zoom 1% under the floor it was supposed to hold.
 */
export const CANVAS_CHROME = 4;
/**
 * THE SMALLEST THE GRAPH MAY BE DRAWN, and the reason the canvas is allowed to outgrow the panel.
 *
 * `fitView` will scale a graph down as far as it takes to make it fit, and the geometry above will
 * fold columns and narrow cards to help it — but both run out, and past that point every pixel the
 * panel is short is paid for out of the words on the cards. Measured in the browser preview before
 * this floor existed: the 12px stop label came out at 6.2px on an 800x700 window, 5.4px at 700x500
 * and 3.7px in a narrow side panel. A pipeline nobody can read is not a smaller pipeline, it is a
 * texture.
 *
 * So legibility is the fixed point and the canvas is the variable: the smallest text on a card is
 * the 11px hint, it may not be drawn under 9px, and that ratio is the zoom the fit may never go
 * below. Where a panel cannot hold the whole graph at that zoom, `minCanvasWidth`/`minCanvasHeight`
 * say how big the canvas has to be anyway and the TAB scrolls to it — the graph is never cut off by
 * the canvas it is drawn in, which is the other half of the promise.
 */
const SMALLEST_CARD_TEXT = 11;
const MIN_DRAWN_TEXT = 9;
export const READABLE_ZOOM = MIN_DRAWN_TEXT / SMALLEST_CARD_TEXT;

export interface FlowLayout {
  /** How far apart two columns' left edges sit. */
  x: number;
  /** How far apart two stages sit, down the pipeline. */
  y: number;
  /** How wide a stop card is drawn. */
  width: number;
  /** The tallest a stop card gets — what the vertical rhythm is measured against. */
  height: number;
  /**
   * 3 = the two waiting stops stand on OPPOSITE sides of the main line, which is what makes the
   * graph wide enough to fill a wide canvas. 2 = both fold to its right, the only shape that fits
   * the activity-bar side panel.
   */
  columns: 2 | 3;
  /** How far left of the main column the dashed way back swings, clear of every card it skips. */
  wayBackOffset: number;
  /**
   * What `fitView` has to keep clear, per side, in CANVAS pixels. Asymmetric on purpose: `fitView`
   * fits the NODES, and the only thing drawn outside them is the dashed way back down the left,
   * whose label the canvas edge sliced in half at a tight padding. A single FRACTION has to buy
   * those ~60px on all four sides at once — which is the fat margin the reader was looking at.
   */
  fitPadding: {
    bottom: `${number}px`;
    left: `${number}px`;
    right: `${number}px`;
    top: `${number}px`;
  };
  /**
   * The canvas this shape needs to be drawn at `READABLE_ZOOM`, in CANVAS pixels. The component
   * gives the canvas the larger of this and the room the panel actually has, so the graph is whole
   * AND readable and the tab scrolls when the panel cannot hold both. Never the other way round:
   * shrinking the graph past this is what made the words unreadable.
   */
  minCanvasHeight: number;
  minCanvasWidth: number;
}

const clamp = (low: number, value: number, high: number) => Math.min(Math.max(value, low), high);

/**
 * The shape the space available wants. Pure arithmetic, so it can be asserted without mounting
 * anything.
 *
 * `frame` is the room the PANEL has — not the canvas, which is sized from what comes back. Read it
 * as one budget, spent in order: `READABLE_ZOOM` turns the frame's width into a width budget in
 * GRAPH pixels, and that budget buys columns, then card width, then — only once a card is as wide
 * as it is worth being — a roomier channel between the columns. Whatever the shape then needs and
 * the frame does not have is asked for as `minCanvasWidth`/`minCanvasHeight` rather than taken out
 * of the zoom.
 *
 * The budget hangs off the WIDTH alone, so the height the answer asks for cannot feed back into the
 * shape: the component grows the canvas to it, the observer fires again with the taller box, and
 * this returns the same layout. A budget spent out of the height (which is what it used to be)
 * chases its own tail the moment the canvas is allowed to grow.
 */
export function layoutFor(frame: { height: number; width: number }): FlowLayout {
  const graphHeight = 5 * STEP_Y + CARD_H;
  // The zoom the shape is being SPENT at. The height still decides it on any panel tall enough to
  // read — that is what fills a wide editor panel with 320px cards — but it may not fall below the
  // floor: under that, a budget priced off the height buys a graph too wide to be read, which is
  // precisely the trade this whole floor exists to refuse.
  const zoomTarget = Math.max(
    Math.max(frame.height - 2 * EDGE - CANVAS_CHROME, 1) / graphHeight,
    READABLE_ZOOM,
  );
  // ...so this is how many graph pixels of WIDTH there are to spend: the frame less its margins,
  // priced at that zoom, less the gutter the dashed way back is drawn in.
  const budget = Math.max(
    (frame.width - 2 * EDGE - CANVAS_CHROME) / zoomTarget - WAY_BACK_GUTTER,
    MIN_CARD_W,
  );
  const columns = budget >= 3 * MIN_CARD_W + 2 * CHANNEL ? 3 : 2;
  // Can this budget afford the roomy floors? When it cannot, the shape gives up card width and
  // channel down to the tight ones before the canvas outgrows the frame and the tab has to scroll
  // — and it gives them up in that order, so the two regimes meet rather than jump: the tight
  // branch stops growing exactly where the roomy one starts.
  const roomy = budget >= columns * MIN_CARD_W + (columns - 1) * CHANNEL;
  const [floorW, ceilW] = roomy ? [MIN_CARD_W, MAX_CARD_W] : [TIGHT_CARD_W, MIN_CARD_W];
  const [floorC, ceilC] = roomy ? [CHANNEL, MAX_CHANNEL] : [TIGHT_CHANNEL, CHANNEL];
  // FLOOR, not round: a shape rounded up past its budget needs a canvas a pixel wider than the
  // frame, and a one-pixel scrollbar under a graph that fits is a worse answer than a 1px margin.
  const width = Math.floor(clamp(floorW, (budget - (columns - 1) * floorC) / columns, ceilW));
  const channel = Math.floor(clamp(floorC, (budget - columns * width) / (columns - 1), ceilC));
  const x = width + channel;
  const graphWidth = columns * width + (columns - 1) * channel;
  // The canvas the component is about to give this shape: the frame, or the smallest canvas that
  // can hold it at the floor, whichever is bigger. Both sides of `fitView`'s own arithmetic —
  // `(canvas - padding) / graph` — solved for the zoom being exactly the floor.
  const minCanvasWidth =
    Math.ceil((graphWidth + WAY_BACK_GUTTER) * READABLE_ZOOM) + 2 * EDGE + CANVAS_CHROME;
  const minCanvasHeight = Math.ceil(graphHeight * READABLE_ZOOM) + 2 * EDGE + CANVAS_CHROME;
  const canvasWidth = Math.max(frame.width, minCanvasWidth);
  const canvasHeight = Math.max(frame.height, minCanvasHeight);
  // What the fit will actually land on, now the shape and the canvas are both known — needed here
  // only to price the way back's gutter, which is a graph-pixel distance asked for in canvas
  // pixels. Solved as a FIXED POINT (`2 * EDGE`, not one): the gutter is charged out of the same
  // width it is being priced against, so quoting it at a zoom the fit cannot reach makes the
  // padding too fat and the real fit lands under the floor.
  const zoom = Math.min(
    Math.max(canvasWidth - 2 * EDGE - CANVAS_CHROME, 1) / (graphWidth + WAY_BACK_GUTTER),
    Math.max(canvasHeight - 2 * EDGE - CANVAS_CHROME, 1) / graphHeight,
  );
  return {
    x,
    y: STEP_Y,
    width,
    height: CARD_H,
    columns,
    // Three columns put a real column where the way back used to run, so it swings clear of that
    // one as well — otherwise it shares a channel with the arrows already crossing it, and two
    // labels land on the same pixels.
    wayBackOffset: (columns === 3 ? x : 0) + WAY_BACK_LANE,
    fitPadding: {
      bottom: `${EDGE}px`,
      left: `${Math.round(WAY_BACK_GUTTER * zoom) + EDGE}px`,
      right: `${EDGE}px`,
      top: `${EDGE}px`,
    },
    minCanvasHeight,
    minCanvasWidth,
  };
}

/** Which column a stop really stands in. Two columns fold both branches onto the same side. */
function columnOf(stop: FlowStop, layout: FlowLayout): number {
  return layout.columns === 3 ? stop.branch : Math.abs(stop.branch);
}

export function stopPosition(stop: FlowStop, layout: FlowLayout): { x: number; y: number } {
  return { x: columnOf(stop, layout) * layout.x, y: stop.step * layout.y };
}

/**
 * WHICH SIDE OF A STOP AN ARROW USES, worked out from where the two stops sit.
 *
 * Every stop carries a handle on each of its four sides, so an arrow can always take the short way
 * round instead of the default one. The pipeline runs downwards, so a step forward leaves the
 * BOTTOM edge; a move RIGHTWARDS between columns leaves the right edge and arrives at the left, a
 * move leftwards the other way about, and the long way back up the main line (a failed check) goes
 * out the left and comes in the left — around the pipeline rather than straight through the cards
 * it skips. Each side has a source handle and a target handle; they sit in the same place and are
 * invisible, and both are needed because a handle in Vue Flow is one or the other, not both.
 *
 * It is the COLUMN a stop ends up in that decides this, not its declared `branch` — the same two
 * stops face each other from different sides once a narrow canvas folds the columns (`columnOf`).
 */
export function linkHandles(
  from: FlowStop,
  to: FlowStop,
  layout: FlowLayout,
): { sourceHandle: string; targetHandle: string } {
  const dstep = to.step - from.step;
  const dcolumn = columnOf(to, layout) - columnOf(from, layout);
  // Rightwards between columns, at the same stage: straight across.
  if (dcolumn > 0) return { sourceHandle: 'r-s', targetHandle: 'l-t' };
  // Leftwards — across, or up and across.
  if (dcolumn < 0) return { sourceHandle: 'l-s', targetHandle: 'r-t' };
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
  /**
   * A worker is running HERE, whatever the count says — the stop is drawn as the active one.
   *
   * USER REPORT, 2026-09-25: the count is a CHECKOUT, and a triage worker that is adding your
   * context to an existing task holds no message for much of its run (see `liveLane` in
   * `tracker/display.ts`), so "Being triaged" read 0 and was dimmed like an empty stop while its
   * worker ran. The worker is the observation; the count is not.
   */
  live: boolean;
  /** Drawn stepped back: nothing counted here AND nothing running here. */
  quiet: boolean;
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
export function stopOfTask(task: BoardTask): keyof BoardCounts | null {
  const raw = task.stateRaw ?? task.state;
  if (raw === 'questions' || raw === 'feedback') return 'parked';
  if (raw === 'in_progress') return 'active';
  if (raw === 'validating') return 'validating';
  if (raw === 'done') return 'doneSession';
  if (raw === 'archived') return null;
  // `blocked` is a BOARD state, never a tracker one: the tracker says `open` and the board works
  // out that something is in the way. Both spellings land here, and so does an open row the router
  // holds back (an ancestor's question, a defer) — the same rule the Tasks view paints it by.
  // A deferred task is out of the serve order, so it carries neither `held` nor `ready`: without
  // this it fell through to Ready to work while no lane could take it (2026-11-18).
  if (task.state === 'blocked' || task.held || task.ready === false || task.deferred) return 'blocked';
  return 'open';
}

export function tasksAtStop(tasks: readonly BoardTask[], key: FlowStopKey): BoardTask[] {
  return tasks.filter(t => stopOfTask(t) === key);
}

/** Live workers standing at each stop, by the lane the stop belongs to. */
function workersAt(stop: FlowStop, agents: readonly BoardAgent[]): number {
  if (!stop.lane) return 0;
  return agents.filter(a => a.alive && a.role === stop.lane).length;
}

/**
 * USER REPORT, 2026-10-28: "task lane shows 2 tasks Being worked on". One lane works one task, but
 * a leftover `in_progress` row (a reaped holder, another window's run) still reads `in_progress`.
 * The stop holds the task a live task worker names; with no such claim, the first one. Every other
 * `in_progress` row is held by nobody, so it stands at Ready: the lane resumes it from there.
 */
function placeTasks(
  tasks: readonly BoardTask[],
  agents: readonly BoardAgent[],
  lanes?: { taskId: string }[],
): BoardTask[] {
  // PARALLEL LANES (USER, 2026-11-14: "1 being worked on" with three workers): every row a live task
  // worker names stays; the first unclaimed one stays only when no worker claims any.
  const claimed = new Set(agents.filter(a => a.alive && a.role === 'task' && a.taskId).map(a => a.taskId));
  for (const l of lanes ?? []) claimed.add(l.taskId);
  const working = tasks.filter(t => stopOfTask(t) === 'active');
  const keep = new Set(working.filter(t => claimed.has(t.id)));
  // With lanes on, Being worked on is the sum of the busy lanes (USER, 2026-11-14: "1 working on"
  // over three idle lanes) — a row no lane holds waits at Ready. One lane keeps the old fallback.
  if (!lanes && keep.size === 0 && working[0]) keep.add(working[0]);
  return tasks.map(t =>
    stopOfTask(t) === 'active' && !keep.has(t) ? { ...t, state: 'open', stateRaw: 'open', ready: true } : t,
  );
}

/** `validating` rows split by whether a live validator names them: being checked, or waiting for one. */
function splitChecks(placed: readonly BoardTask[], agents: readonly BoardAgent[]) {
  const held = new Set(agents.filter(a => a.alive && a.role === 'validate' && a.taskId).map(a => a.taskId));
  const all = tasksAtStop(placed, 'validating');
  return { validating: all.filter(t => held.has(t.id)), toValidate: all.filter(t => !held.has(t.id)) };
}

export function flowNodes(snapshot: BoardSnapshot, layout: FlowLayout): FlowNode[] {
  const par = snapshot.lane?.parallel;
  const placed = placeTasks(snapshot.tasks ?? [], snapshot.agents ?? [], par?.on ? par.taskLanes : undefined);
  const triageWorkers = (snapshot.agents ?? []).filter(a => a.alive && a.role === 'triage').length;
  const checks = splitChecks(placed, snapshot.agents ?? []);
  const weave = snapshot.lane?.parallel?.weave;
  const weaveIds = weave ? [...(weave.current ? [weave.current.taskId] : []), ...weave.queue] : [];
  return FLOW_STOPS.map(stop => {
    const workers = workersAt(stop, snapshot.agents ?? []);
    const tasks =
      stop.key === 'weaving'
        ? (snapshot.tasks ?? []).filter(t => weaveIds.includes(t.id))
        : stop.key === 'validating' || stop.key === 'toValidate'
        ? checks[stop.key]
        : stop.holds === 'tasks'
          ? tasksAtStop(placed, stop.key)
          : [];
    const count =
      stop.key === 'weaving'
        ? weave || countAt(snapshot.counts, 'validating') !== null
          ? weaveIds.length
          : null
        : stop.key === 'validating' || stop.key === 'toValidate'
        ? checkCount(snapshot.counts, checks, stop.key)
        : stop.key === 'triaging'
        ? triagingCount(snapshot.counts, workers)
        : stop.key === 'unprocessed'
          ? waitingCount(snapshot.counts, triageWorkers)
          : // The board lists live tasks only, so a finished one is almost never on the list.
            stop.holds === 'tasks' && stop.key !== 'doneSession'
            ? listedCount(countAt(snapshot.counts, stop.key), tasks.length)
            : countAt(snapshot.counts, stop.key);
    return {
      id: stop.key,
      type: 'stop' as const,
      position: stopPosition(stop, layout),
      data: {
        stop,
        count,
        workers,
        live: workers > 0,
        quiet: !count && workers === 0,
        // The questions themselves are the thing you act on, and the number of them is not the
        // number of tasks they hold still — one task can carry several.
        also:
          stop.key === 'parked' && snapshot.counts.questions !== null
            ? `${snapshot.counts.questions} question${snapshot.counts.questions === 1 ? '' : 's'} to answer`
            : undefined,
        tasks,
      },
      draggable: false as const,
      selectable: true as const,
    };
  });
}

/** The `validating` rows split as listed, by the same rule every task stop counts by. */
function checkCount(
  counts: BoardCounts,
  checks: ReturnType<typeof splitChecks>,
  key: 'toValidate' | 'validating',
): null | number {
  return listedCount(countAt(counts, 'validating'), checks[key].length);
}

/**
 * USER REPORT, 2026-10-27: "0 being triaged, 1 worker". The tracker count is a checkout, stamped only
 * once the worker opens its message, and adding context to a task holds none. A triage lane is launched
 * for one unit of work, so each live triage worker counts from launch to exit; checkouts no local
 * worker holds (another window's) still count.
 */
function triagingCount(counts: BoardCounts, workers: number): null | number {
  const checkedOut = countAt(counts, 'triaging');
  if (checkedOut === null) return workers > 0 ? workers : null;
  return Math.max(checkedOut, workers);
}

/**
 * USER REPORT, 2026-10-28: a message "Being triaged" was also counted in "Messages to triage". The
 * tracker takes a message off `unprocessed` only once it is checked out; the workers `triagingCount`
 * adds above the checkouts hold one not yet checked out, so it leaves the waiting count here.
 */
export function waitingCount(counts: BoardCounts, workers: number): null | number {
  const waiting = countAt(counts, 'unprocessed');
  if (waiting === null) return null;
  const uncheckedOut = Math.max(0, workers - (countAt(counts, 'triaging') ?? 0));
  return Math.max(0, waiting - uncheckedOut);
}

/**
 * USER REPORT, 2026-10-28: "0 being checked" over a card listing the task being checked. A task
 * stop counts the tasks its card lists, so the number and the list never disagree and the stops add
 * up to the total. Null stays only when the tracker sent nothing and no task crossed either.
 */
function listedCount(tally: null | number, listed: number): null | number {
  return tally === null && listed === 0 ? null : listed;
}

function countAt(counts: BoardCounts, key: keyof BoardCounts): null | number {
  const value = counts[key];
  return typeof value === 'number' ? value : null;
}

/**
 * An arrow is ANIMATED when the stop it LEAVES has a live worker on it: that worker's job ends by
 * sending the work down one of those arrows, so every one of them — a way back included — is where
 * it may go next. A board at rest is still, so the movement on screen means something rather than
 * being decoration.
 *
 * USER REPORT, 2026-09-25: "some dashed arrows are animated and some are not, even if prior block
 * is running a job". The rule used to ask for a worker at the TARGET as well, so an arrow out of a
 * running stop moved only when the next stop happened to have a lane of its own and a worker on it:
 * "filed as tasks" and "worker asks" never moved, "worker says done" only with a validate worker
 * alive too, and "ready to work" moved although nothing runs there.
 */
export function flowEdges(snapshot: BoardSnapshot, layout: FlowLayout): FlowEdge[] {
  return FLOW_LINKS.map(link => {
    const source = FLOW_STOPS.find(s => s.key === link.from);
    const target = FLOW_STOPS.find(s => s.key === link.to);
    if (!source || !target) throw new Error(`flowEdges: ${link.from} -> ${link.to} names no stop`);
    const moving = workersAt(source, snapshot.agents ?? []) > 0;
    return {
      id: `${link.from}->${link.to}`,
      source: link.from,
      target: link.to,
      ...linkHandles(source, target, layout),
      ...(columnOf(target, layout) === columnOf(source, layout) && target.step < source.step
        ? {
            type: 'smoothstep' as const,
            pathOptions: { offset: layout.wayBackOffset, borderRadius: 12 },
          }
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
 * THE TOTAL THE STOPS BREAK DOWN — every task neither done nor archived, shown as Flow's own
 * number beside the sentence (USER, 2026-10-02: "it could also show total tasks that are not
 * finished"). Null = the tracker sent no number, which the template shows as a dash.
 */
export function flowRemaining(counts: BoardCounts, tasks: readonly BoardTask[] = []): null | number {
  const live = tasks.filter(t => {
    const at = stopOfTask(t);
    return at !== null && at !== 'doneSession';
  }).length;
  return listedCount(countAt(counts, 'remaining'), live);
}

/**
 * The sentence beside the total, said only when the total needs explaining: unread, or zero. How
 * a non-zero total splits is not said — the stops below already count it (USER, 2026-10-02: the
 * ready/in-worker split "duplicates what we have in flow").
 */
export function flowSummary(counts: BoardCounts): null | string {
  // `countAt`, not `=== null`: a host older than this bundle sends a snapshot with the field
  // ABSENT, which is the same fact ("not read") wearing a different value — and the difference is
  // one the reader saw as the word "undefined" in the sentence.
  const remaining = countAt(counts, 'remaining');
  if (remaining === null) return 'The tracker did not answer for this snapshot.';
  if (remaining === 0) return 'Nothing left: every task in this folder is finished.';
  return null;
}

/** The Flow view's message line: messages still waiting to be fulfilled, and fulfilled this session. */
export function flowMessages(counts: BoardCounts): string {
  const waiting = countAt(counts, 'unfulfilled');
  const noun = waiting === 1 ? 'message' : 'messages';
  return `${waiting ?? '—'} ${noun} not yet fulfilled · ${counts.fulfilledSession ?? 0} fulfilled this session`;
}

/**
 * WHAT A STOP'S PANEL SAYS ABOUT ONE TASK beyond its title — the facts that decide whether the
 * reader needs to open it. USER REQUEST, 2026-09-25: _"flow, when hovering blocks, must show extra
 * info. e.g. task list, task details"_. Every stop is one state already, so the state itself is
 * not repeated; what differs between two tasks at the same stop is how far along each one is and
 * what it is waiting on.
 */
export function taskFacts(task: BoardTask, agents: readonly BoardAgent[]): string[] {
  const facts: string[] = [];
  for (const a of agents) {
    if (a.alive && a.taskId === task.id) facts.push(`${a.name} is working on it`);
  }
  const total = task.acsTotal ?? task.acs?.length ?? 0;
  if (total > 0) facts.push(`${task.acChecks?.length ?? 0} of ${total} criteria verified`);
  const waiting = (task.questions ?? []).filter(q => !q.answer && !q.settled).length;
  if (waiting > 0) facts.push(`${waiting} question${waiting === 1 ? '' : 's'} waiting on you`);
  const blockers = task.blockedBy ?? [];
  if (blockers.length > 0) {
    const named = blockers.slice(0, 2).map(b => b.summary).join('; ');
    const more = blockers.length > 2 ? ` and ${blockers.length - 2} more` : '';
    facts.push(`Waiting on: ${named}${more}`);
  }
  const subtasks = task.subtasksTotal ?? 0;
  if (subtasks > 0)
    facts.push(`${subtasks - (task.children ?? 0)} of ${subtasks} subtask${subtasks === 1 ? '' : 's'} done`);
  return facts;
}
