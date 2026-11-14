import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { BoardAgent, BoardSnapshot, BoardTask } from '../shared/protocol.ts';
import { EMPTY_BOARD } from '../shared/empty-board.ts';
import {
  FLOW_LINKS,
  FLOW_STOPS,
  type FlowLayout,
  flowEdges,
  flowLaneEdges,
  flowLaneNodes,
  flowNodes,
  flowRemaining,
  flowSummary,
  CANVAS_CHROME,
  layoutFor,
  PARALLEL_ROWS,
  linkHandles,
  READABLE_ZOOM,
  stopOfTask,
  stopPosition,
  tasksAtStop,
} from './flow-graph.ts';

/**
 * THE FLOW BOARD IS THE SAME BOARD — that is the whole claim, and everything here checks it.
 *
 * It invents no numbers (every stop reads a `BoardCounts` key), it tells "not read" from zero,
 * it puts every task somewhere, and the arrows between the stops are a
 * connected pipeline rather than a pretty arrangement.
 */
const task = (t: Partial<BoardTask> & { id: string }): BoardTask => ({
  ask: t.id,
  state: 'open',
  ...t,
});

/**
 * The two shapes the canvas comes in: a wide editor panel, and the activity-bar side panel. These
 * are measured boxes rather than round numbers — the geometry is a function OF the canvas, so a
 * made-up one would prove nothing about the thing that ships.
 */
const WIDE = layoutFor({ height: 720, width: 1058 });
const COLUMN = layoutFor({ height: 800, width: 300 });

const agent = (role: BoardAgent['role'], alive: boolean): BoardAgent =>
  ({ name: `w-${role}`, role, alive }) as BoardAgent;

const boardWith = (over: Partial<BoardSnapshot>): BoardSnapshot => ({
  ...EMPTY_BOARD,
  connected: true,
  ...over,
  counts: { ...EMPTY_BOARD.counts, ...(over.counts ?? {}) },
});

describe('the stops', () => {
  it('reads every one of its numbers off the board the other tabs read', () => {
    const board = boardWith({
      counts: {
        ...EMPTY_BOARD.counts,
        open: 7,
        blocked: 3,
        active: 1,
        parked: 2,
        validating: 1,
        doneSession: 4,
        unprocessed: 5,
        triaging: 1,
        questions: 2,
        remaining: 14,
      },
      // Task stops count the tasks their cards list (USER REPORT, 2026-10-28).
      tasks: [
        ...Array.from({ length: 7 }, (_, i) => task({ id: `o${i}`, state: 'open' })),
        ...Array.from({ length: 3 }, (_, i) => task({ id: `b${i}`, state: 'blocked' })),
        task({ id: 'a', state: 'in_progress' }),
        ...Array.from({ length: 2 }, (_, i) => task({ id: `p${i}`, state: 'open', stateRaw: 'questions' })),
        task({ id: 'v', state: 'validating' }),
        ...Array.from({ length: 4 }, (_, i) => task({ id: `d${i}`, state: 'done' })),
      ],
    });
    const byKey = Object.fromEntries(flowNodes(board, WIDE).map(n => [n.id, n.data.count]));
    expect(byKey).toEqual({
      unprocessed: 5,
      triaging: 1,
      open: 7,
      blocked: 3,
      active: 1,
      parked: 2,
      validating: 1,
      doneSession: 4,
    });
  });

  it('carries "not read" through as null rather than as a zero', () => {
    // USER REPORT, 2026-09-17/18: a failed read painted as zeros is a board claiming an empty
    // project. A second surface must not reintroduce that.
    const nodes = flowNodes(boardWith({}), WIDE);
    expect(nodes.every(n => n.data.count === null || n.id === 'doneSession')).toBe(true);
  });

  it('counts only the LIVE workers standing at a stop, and only on its own lane', () => {
    const board = boardWith({
      agents: [
        agent('task', true),
        agent('task', false),
        agent('triage', true),
        agent('validate', true),
      ],
    });
    const workers = Object.fromEntries(flowNodes(board, WIDE).map(n => [n.id, n.data.workers]));
    expect(workers.active).toBe(1);
    expect(workers.triaging).toBe(1);
    expect(workers.validating).toBe(1);
    expect(workers.open).toBe(0);
  });

  it('lights the triage stop while a triage worker runs, even with no message checked out', () => {
    // USER REPORT, 2026-09-25: adding context to a task runs the triage lane, but the worker holds
    // no message for it — `triaging` stays 0 and the stop was dimmed like an empty one.
    const board = boardWith({
      counts: { ...EMPTY_BOARD.counts, triaging: 0 },
      agents: [agent('triage', true)],
    });
    const triaging = flowNodes(board, WIDE).find(n => n.id === 'triaging');
    expect(triaging?.data.live).toBe(true);
    expect(triaging?.data.quiet).toBe(false);
  });

  it('counts each live triage worker at the triage stop, even before it opens a message', () => {
    // USER REPORT, 2026-10-27: a lane is launched for work, so the count follows the launch, not the
    // worker later opening its message. Adding context to a task runs this lane too and holds no message.
    const board = boardWith({
      counts: { ...EMPTY_BOARD.counts, triaging: 0, unprocessed: 2 },
      agents: [agent('triage', true)],
    });
    const triaging = flowNodes(board, WIDE).find(n => n.id === 'triaging');
    expect(triaging?.data.count).toBe(1);
    expect(triaging?.data.also).toBeUndefined();
  });

  it('does not count a message being triaged under Messages to triage too', () => {
    const counts = (unprocessed: number, triaging: number, agents: BoardAgent[]) => {
      const nodes = flowNodes(boardWith({ counts: { ...EMPTY_BOARD.counts, triaging, unprocessed }, agents }), WIDE);
      return [nodes.find(n => n.id === 'unprocessed')?.data.count, nodes.find(n => n.id === 'triaging')?.data.count];
    };
    // Worker launched, message not checked out yet: tracker still counts it as waiting.
    expect(counts(1, 0, [agent('triage', true)])).toEqual([0, 1]);
    expect(counts(3, 0, [agent('triage', true)])).toEqual([2, 1]);
    // Checked out: the tracker already took it off the waiting tally.
    expect(counts(0, 1, [agent('triage', true)])).toEqual([0, 1]);
    expect(counts(2, 0, [])).toEqual([2, 0]);
  });

  it('never counts fewer than the messages checked out, nor finished or other-lane workers', () => {
    const count = (triaging: null | number, agents: BoardAgent[]) =>
      flowNodes(boardWith({ counts: { ...EMPTY_BOARD.counts, triaging }, agents }), WIDE).find(n => n.id === 'triaging')
        ?.data.count;
    expect(count(2, [agent('triage', true)])).toBe(2);
    expect(count(1, [agent('triage', true), agent('triage', true)])).toBe(2);
    expect(count(0, [agent('triage', false), agent('task', true)])).toBe(0);
    expect(count(null, [])).toBeNull();
    expect(count(null, [agent('triage', true)])).toBe(1);
  });

  it('hover text on the triage stop no longer explains away a 0 beside a worker', () => {
    const title = FLOW_STOPS.find(s => s.key === 'triaging')?.title ?? '';
    expect(title).not.toMatch(/reads 0 while a triage worker/);
  });

  it('steps a stop back only when nothing is counted there and nothing runs there', () => {
    const board = boardWith({
      counts: { ...EMPTY_BOARD.counts, triaging: 0, open: 3 },
      tasks: [task({ id: 'o', state: 'open' })],
      agents: [agent('triage', false)],
    });
    const byKey = Object.fromEntries(flowNodes(board, WIDE).map(n => [n.id, n.data]));
    expect(byKey.triaging?.live).toBe(false);
    expect(byKey.triaging?.quiet).toBe(true);
    expect(byKey.open?.quiet).toBe(false);
  });

  it('draws the live stop lit and uses the live/quiet state, not the count, to dim', () => {
    const tab = readFileSync(new URL('./components/FlowTab.vue', import.meta.url), 'utf8');
    expect(tab).toContain('live: data.live');
    expect(tab).toContain('zero: data.quiet');
  });

  it('says how many questions are behind the tasks that wait on you', () => {
    const board = boardWith({ counts: { ...EMPTY_BOARD.counts, parked: 2, questions: 3 } });
    const parked = flowNodes(board, WIDE).find(n => n.id === 'parked');
    // Two tasks, three questions: one task can carry several, and the numbers are not the same fact.
    expect(parked?.data.also).toBe('3 questions to answer');
  });

  it('gives each stop its own place, so no two land on top of each other', () => {
    const seen = new Set(
      flowNodes(boardWith({}), WIDE).map(n => `${n.position.x},${n.position.y}`),
    );
    expect(seen.size).toBe(FLOW_STOPS.length);
  });
});

describe('where a task is standing', () => {
  it('puts every board state at exactly one stop', () => {
    expect(stopOfTask(task({ id: 'a', state: 'open' }))).toBe('open');
    expect(stopOfTask(task({ id: 'b', state: 'blocked' }))).toBe('blocked');
    expect(stopOfTask(task({ id: 'c', state: 'in_progress' }))).toBe('active');
    expect(stopOfTask(task({ id: 'd', state: 'validating' }))).toBe('validating');
    expect(stopOfTask(task({ id: 'e', state: 'done' }))).toBe('doneSession');
    // The tracker's own spellings for "a question is holding this still".
    expect(stopOfTask(task({ id: 'f', state: 'open', stateRaw: 'questions' }))).toBe('parked');
    expect(stopOfTask(task({ id: 'g', state: 'open', stateRaw: 'feedback' }))).toBe('parked');
    // Archived work is out of the pipeline entirely — it is not standing anywhere.
    expect(stopOfTask(task({ id: 'h', state: 'done', stateRaw: 'archived' }))).toBeNull();
  });

  it('puts an open task the router holds back at Blocked, not Ready', () => {
    expect(stopOfTask(task({ id: 'a', state: 'open', held: true }))).toBe('blocked');
  });

  it('names a stop that exists for every task the board can carry', () => {
    const keys = new Set<string>(FLOW_STOPS.map(s => s.key));
    for (const state of ['open', 'blocked', 'in_progress', 'validating', 'done'] as const) {
      const at = stopOfTask(task({ id: state, state }));
      expect(at === null || keys.has(at)).toBe(true);
    }
  });

  it('hands a stop the tasks that are actually at it, and no others', () => {
    const tasks = [
      task({ id: 'a', state: 'open' }),
      task({ id: 'b', state: 'blocked' }),
      task({ id: 'c', state: 'open', stateRaw: 'questions' }),
    ];
    expect(tasksAtStop(tasks, 'open').map(t => t.id)).toEqual(['a']);
    expect(tasksAtStop(tasks, 'parked').map(t => t.id)).toEqual(['c']);
    const nodes = flowNodes(boardWith({ tasks }), WIDE);
    // A stop that holds MESSAGES never shows a task list: messages do not cross the bridge, and an
    // empty list there would read as "there are none".
    expect(nodes.find(n => n.id === 'unprocessed')?.data.tasks).toEqual([]);
    expect(nodes.find(n => n.id === 'blocked')?.data.tasks.map(t => t.id)).toEqual(['b']);
  });

  // USER REPORT, 2026-10-28: the task lane showed 2 tasks Being worked on; one lane works one task.
  describe('one task per lane at Being worked on', () => {
    const two = [task({ id: 'x', state: 'in_progress' }), task({ id: 'y', state: 'in_progress' })];
    const at = (board: BoardSnapshot, key: string) =>
      flowNodes(board, WIDE).find(n => n.id === key)?.data;

    it('shows only the task the live worker holds; the other at Ready', () => {
      const worker = { ...agent('task', true), taskId: 'y' };
      const board = boardWith({ tasks: two, agents: [worker] });
      expect(at(board, 'active')?.tasks.map(t => t.id)).toEqual(['y']);
      expect(at(board, 'active')?.count).toBe(1);
      expect(at(board, 'open')?.tasks.map(t => t.id)).toEqual(['x']);
    });

    it('shows at most one when no worker names its task', () => {
      const board = boardWith({ tasks: two });
      expect(at(board, 'active')?.tasks).toHaveLength(1);
      expect(at(board, 'open')?.tasks).toHaveLength(1);
    });

    it('ignores a dead worker and a non-task lane claiming a task', () => {
      const agents = [{ ...agent('task', false), taskId: 'x' }, { ...agent('validate', true), taskId: 'x' }];
      const board = boardWith({ tasks: two, agents });
      expect(at(board, 'active')?.tasks.map(t => t.id)).toEqual(['x']);
    });

    it('keeps a single in-progress task at Being worked on', () => {
      expect(at(boardWith({ tasks: [two[0]] }), 'active')?.tasks.map(t => t.id)).toEqual(['x']);
    });
  });
});

describe('the arrows', () => {
  it('only joins stops that exist', () => {
    const keys = new Set<string>(FLOW_STOPS.map(s => s.key));
    for (const link of FLOW_LINKS) {
      expect(keys.has(link.from), link.from).toBe(true);
      expect(keys.has(link.to), link.to).toBe(true);
    }
  });

  it('leaves no stop stranded — every one is reachable and leads somewhere', () => {
    // A stop with no arrows is a number on a graph pretending to be a stage of work.
    for (const stop of FLOW_STOPS) {
      const touched = FLOW_LINKS.some(l => l.from === stop.key || l.to === stop.key);
      expect(touched, `${stop.key} has no arrow`).toBe(true);
    }
    // And the pipeline runs end to end: the inbox reaches finished work.
    const reached = new Set(['unprocessed']);
    for (const _pass of FLOW_LINKS) {
      for (const l of FLOW_LINKS) if (reached.has(l.from)) reached.add(l.to);
    }
    expect(reached.has('doneSession')).toBe(true);
  });

  it('keeps every arrow still while no worker is running', () => {
    const edges = flowEdges(
      boardWith({
        counts: { ...EMPTY_BOARD.counts, open: 9, parked: 3, validating: 2 },
        agents: [agent('task', false), agent('validate', false)],
      }),
      WIDE,
    );
    // Work waiting everywhere and nobody to move it is a STOPPED board, and it has to look stopped.
    for (const edge of edges) expect(edge.animated, edge.id).toBe(false);
  });

  it('animates every arrow out of a running stop, and only those', () => {
    for (const lane of ['triage', 'task', 'validate'] as const) {
      const edges = flowEdges(boardWith({ agents: [agent(lane, true)] }), WIDE);
      const running = FLOW_STOPS.find(s => s.lane === lane)?.key;
      for (const edge of edges) {
        expect(edge.animated, `${lane} running: ${edge.id}`).toBe(edge.source === running);
      }
    }
  });

  it('draws a way back as an exception and a step forward as the rule', () => {
    const edges = flowEdges(boardWith({}), WIDE);
    const back = edges.find(e => e.id === 'parked->open');
    const forward = edges.find(e => e.id === 'open->active');
    expect(back?.style.strokeDasharray).toBeTruthy();
    expect(forward?.style.strokeDasharray).toBeUndefined();
    expect(edges.every(e => e.markerEnd === 'arrowclosed')).toBe(true);
  });

  it('takes the short way round between two stops', () => {
    const at = (key: string) => FLOW_STOPS.find(s => s.key === key)!;
    // A step along the pipeline is a step DOWN: out of the bottom edge, into the top.
    expect(linkHandles(at('open'), at('active'), WIDE)).toEqual({
      sourceHandle: 'b-s',
      targetHandle: 't-t',
    });
    // Sideways between columns: out of the edge that faces the other one, in through its opposite.
    expect(linkHandles(at('active'), at('parked'), WIDE)).toEqual({
      sourceHandle: 'r-s',
      targetHandle: 'l-t',
    });
    // `blocked` stands LEFT of the main line on a wide canvas and RIGHT of it in the side panel, so
    // the same arrow leaves by the opposite edge in the two shapes. Reading it off the declared
    // `branch` instead of the column it landed in is how it ends up pointing backwards.
    expect(linkHandles(at('blocked'), at('open'), WIDE)).toEqual({
      sourceHandle: 'r-s',
      targetHandle: 'l-t',
    });
    expect(linkHandles(at('blocked'), at('open'), COLUMN)).toEqual({
      sourceHandle: 'l-s',
      targetHandle: 'r-t',
    });
    // All the way back up the pipeline: around the left of everything, not through it.
    expect(linkHandles(at('validating'), at('open'), WIDE)).toEqual({
      sourceHandle: 'l-s',
      targetHandle: 'l-t',
    });
  });

  it('runs downwards, in columns wide enough to write an arrow label between', () => {
    const at = (key: string) => FLOW_STOPS.find(s => s.key === key)!;
    for (const layout of [WIDE, COLUMN]) {
      // The pipeline is the Y axis. A stage further along is BELOW the one before it, never beside.
      expect(stopPosition(at('active'), layout).y).toBeGreaterThan(
        stopPosition(at('open'), layout).y,
      );
      expect(stopPosition(at('active'), layout).x).toBe(stopPosition(at('open'), layout).x);
      // The sideways move: a branch column, at the same height as the stage it came from.
      expect(stopPosition(at('parked'), layout).x).toBeGreaterThan(
        stopPosition(at('active'), layout).x,
      );
      expect(stopPosition(at('parked'), layout).y).toBe(stopPosition(at('active'), layout).y);
      // The channel between two columns is where the arrow between them writes its label, and at
      // 28px it wrote it through the side of both cards instead.
      expect(layout.x - layout.width).toBeGreaterThanOrEqual(80);
    }
    // Wide: the two waiting stops stand on OPPOSITE sides of the main line. Narrow: both fold to
    // the same side, because one branch column is all a side panel has room for.
    expect(stopPosition(at('blocked'), WIDE).x).toBeLessThan(stopPosition(at('open'), WIDE).x);
    expect(stopPosition(at('blocked'), COLUMN).x).toBe(stopPosition(at('parked'), COLUMN).x);
  });

  it('never draws the graph smaller than it can be read, whatever the panel', () => {
    // Vue Flow's own fit, arithmetic for arithmetic: it takes the smaller of the two axes, each
    // measured after that side's padding has been taken off — of the CANVAS, which is the frame or
    // `minCanvas*`, whichever is bigger. `fill` is then the share of that canvas's width the graph
    // is actually painted on: the number that was 0.30 before the geometry was made to follow the
    // canvas at all.
    const drawn = (frame: { height: number; width: number }) => {
      const layout = layoutFor(frame);
      const pad = (side: keyof FlowLayout['fitPadding']) =>
        Number.parseFloat(layout.fitPadding[side]);
      const xs = FLOW_STOPS.map(s => stopPosition(s, layout).x);
      const ys = FLOW_STOPS.map(s => stopPosition(s, layout).y);
      const graphWidth = Math.max(...xs) - Math.min(...xs) + layout.width;
      const graphHeight = Math.max(...ys) - Math.min(...ys) + layout.height;
      // The canvas the component gives it: the frame, or `minCanvas*` when the frame is too small
      // to hold the graph at the floor — in which case the tab scrolls to it.
      const canvasWidth = Math.max(frame.width, layout.minCanvasWidth);
      const canvasHeight = Math.max(frame.height, layout.minCanvasHeight);
      const grew = canvasWidth > frame.width || canvasHeight > frame.height;
      // ...and what Vue Flow is DRAWN in is that, less the canvas's own border and hairline.
      const width = canvasWidth - CANVAS_CHROME;
      const height = canvasHeight - CANVAS_CHROME;
      const zoom = Math.min(
        (width - pad('left') - pad('right')) / graphWidth,
        (height - pad('top') - pad('bottom')) / graphHeight,
      );
      return { fill: (graphWidth * zoom) / width, grew, zoom };
    };

    // THE FLOOR, on every shape of panel there is. Below it the words on the cards stop being
    // words: measured in the browser preview before it existed, the 12px stop label was drawn at
    // 6.2px on an 800x700 window, 5.4px at 700x500 and 3.7px in a narrow side panel.
    for (const frame of [
      { height: 720, width: 1058 }, // a wide editor panel
      { height: 732, width: 1568 }, // the same, maximised
      { height: 404, width: 768 }, // a short editor panel
      { height: 380, width: 1368 }, // the bottom panel: all width, no height
      { height: 503, width: 308 }, // the activity-bar side panel
      { height: 401, width: 228 }, // ...dragged in as narrow as it goes
      { height: 800, width: 300 },
    ]) {
      expect(drawn(frame).zoom, `${frame.width}x${frame.height}`).toBeGreaterThanOrEqual(
        READABLE_ZOOM,
      );
    }

    // A wide editor panel — where the graph used to paint 30% of the width at zoom 0.73, and a
    // 12px label came out at 8.7px. The height decides the zoom here, well above the floor, and
    // the panel holds the whole graph: no scrolling is asked of the reader for this one.
    const wide = drawn({ height: 720, width: 1058 });
    expect(wide.fill).toBeGreaterThan(0.85);
    expect(wide.zoom).toBeGreaterThan(0.85);
    expect(wide.grew).toBe(false);

    // The activity-bar side panel: 300px cannot hold two 172px cards and the arrow label between
    // them at a readable zoom, and no arrangement of those pixels can. So the canvas takes the
    // room it needs and the tab scrolls to it — that is the trade, and it is made in one place.
    const column = drawn({ height: 800, width: 300 });
    expect(column.grew).toBe(true);
    // ...but it asks for as little of that scroll as it can: the tight card and channel are spent
    // first, which is worth ~90px of sideways scroll in a side panel this narrow, and buys back
    // the whole of it on anything from about 390px up.
    expect(layoutFor({ height: 800, width: 300 }).minCanvasWidth).toBeLessThan(400);
    expect(drawn({ height: 900, width: 390 }).grew).toBe(false);
  });

  it('asks fitView for the gutter the dashed way back needs, and only on that side', () => {
    for (const layout of [WIDE, COLUMN]) {
      const pad = (side: keyof FlowLayout['fitPadding']) =>
        Number.parseFloat(layout.fitPadding[side]);
      // `fitView` fits the NODES; the way back loops out past them to the LEFT and carries a label
      // there. Per-side pixels, so that gutter is not also charged to the other three sides — one
      // fraction big enough for it was the fat margin the reader was looking at.
      expect(pad('left')).toBeGreaterThan(pad('right'));
      expect(pad('right')).toBe(pad('top'));
      expect(pad('top')).toBe(pad('bottom'));
      // Far enough out to clear every card it skips — including the branch column, when a wide
      // canvas has put one to the main line's left.
      expect(layout.wayBackOffset).toBeGreaterThanOrEqual(32);
    }
    expect(WIDE.wayBackOffset).toBeGreaterThan(WIDE.x);
    expect(COLUMN.wayBackOffset).toBeLessThan(COLUMN.x);
  });

  it('gives the canvas every pixel of the window the shell is not using', () => {
    const template = readFileSync(new URL('./components/FlowTab.vue', import.meta.url), 'utf8');
    // MEASURED, never `100vh` minus a constant. The bar above the graph is sticky and wraps on a
    // narrow panel, so its height is 170px in an editor tab and 243px in the activity-bar view —
    // a constant is wrong in one of them, and it was wrong by enough to hang the canvas below the
    // fold. The fit is height-limited, so this is also where the legibility comes from.
    expect(template).toContain('window.innerHeight - el.offsetTop - SHELL_FOOT');
    expect(template).not.toMatch(/h-\[(calc\()?\d+vh/);
    // ...and it is a FLOOR under the canvas, not a ceiling over it. The measured height is bound
    // as `min-height` and the canvas carries `minCanvas*`, so a panel too small to hold the
    // pipeline at a readable zoom is answered by a tab that scrolls rather than by 4px labels.
    expect(template).toContain('minHeight: bodyHeight');
    expect(template).toContain('layout.minCanvasHeight');
    expect(template).toContain('layout.minCanvasWidth');
    // The observer reads the FRAME. Reading the canvas would feed `minCanvas*` back into the
    // layout that produced it.
    expect(template).toContain('observer.observe(frame.value)');
  });

  it('points every arrow at a handle the node really renders', () => {
    const template = readFileSync(new URL('./components/FlowTab.vue', import.meta.url), 'utf8');
    for (const edge of flowEdges(boardWith({}), WIDE)) {
      expect(template, edge.id).toContain(`id: '${edge.sourceHandle}'`);
      expect(template, edge.id).toContain(`id: '${edge.targetHandle}'`);
    }
  });
});

describe('the sentence under the graph', () => {
  it('says nothing about a non-zero total, which the stops already break down', () => {
    expect(
      flowSummary({ ...EMPTY_BOARD.counts, remaining: 12, open: 9, active: 1, validating: 2 }),
    ).toBeNull();
  });

  it('gives the unfinished total as a number of its own, null when unread', () => {
    expect(flowRemaining({ ...EMPTY_BOARD.counts, remaining: 12 }, [task({ id: 'o', state: 'open' })])).toBe(1);
    expect(flowRemaining({ ...EMPTY_BOARD.counts, remaining: 0 })).toBe(0);
    expect(flowRemaining(EMPTY_BOARD.counts)).toBeNull();
  });

  it('reads a field the host did not send as unread, not as the word "undefined"', () => {
    // Seen in the browser preview, 2026-09-19: a snapshot from a host that predates `remaining`
    // leaves the field absent, and the sentence read "undefined tasks not finished".
    const older = { ...EMPTY_BOARD.counts } as Record<string, unknown>;
    delete older.remaining;
    expect(flowSummary(older as never)).toContain('did not answer');
    expect(flowSummary(older as never)).not.toContain('undefined');
  });

  it('says an empty tracker is finished, and an unread one is unread', () => {
    expect(flowSummary({ ...EMPTY_BOARD.counts, remaining: 0 })).toContain('every task');
    expect(flowSummary(EMPTY_BOARD.counts)).toContain('did not answer');
  });
});

describe('stop counts match the tasks listed', () => {
  it('counts the one task being checked even when the tally says 0', () => {
    const tasks = [task({ id: 'v', state: 'validating' })];
    const board = boardWith({ tasks, counts: { ...EMPTY_BOARD.counts, validating: 0, remaining: 0 } });
    const node = flowNodes(board, WIDE).find(n => n.id === 'validating');
    expect(node?.data.count).toBe(1);
    expect(node?.data.tasks.map(t => t.id)).toEqual(['v']);
    expect(node?.data.quiet).toBe(false);
  });

  it('every task stop count equals its list, and the live stops sum to the total', () => {
    const tasks = [
      task({ id: 'a', state: 'open' }),
      task({ id: 'b', state: 'blocked' }),
      task({ id: 'c', state: 'open', stateRaw: 'questions' }),
      task({ id: 'd', state: 'in_progress' }),
      task({ id: 'e', state: 'validating' }),
      task({ id: 'f', state: 'done' }),
    ];
    const counts = { ...EMPTY_BOARD.counts, open: 7, blocked: 0, parked: 3, active: 0, validating: 0, remaining: 2 };
    const board = boardWith({ tasks, counts });
    const nodes = flowNodes(board, WIDE).filter(n => n.data.stop.holds === 'tasks');
    for (const n of nodes.filter(n => n.id !== 'doneSession')) expect(n.data.count, n.id).toBe(n.data.tasks.length);
    const live = nodes.filter(n => n.id !== 'doneSession').reduce((s, n) => s + (n.data.count ?? 0), 0);
    expect(live).toBe(5);
    expect(flowRemaining(counts, tasks)).toBe(5);
  });

  it('counts tasks finished this session though the board lists no finished task', () => {
    // USER REPORT, 2026-11-01: ~100 tasks finished in one open window, "Finished here" stayed 0.
    // The board lists only live tasks, so a count taken off the list is always 0 here.
    const board = boardWith({ tasks: [], counts: { ...EMPTY_BOARD.counts, doneSession: 82 } });
    expect(flowNodes(board, WIDE).find(n => n.id === 'doneSession')?.data.count).toBe(82);
  });

  it('keeps "not read" when the tracker sent nothing and no tasks crossed', () => {
    const nodes = flowNodes(boardWith({ tasks: [] }), WIDE);
    expect(nodes.find(n => n.id === 'validating')?.data.count).toBeNull();
    expect(flowRemaining(EMPTY_BOARD.counts, [])).toBeNull();
  });
});

describe('the parallel lanes', () => {
  const parallel = (taskLanes: { taskId: string; summary?: string }[], on = true, lanes = 3): BoardSnapshot =>
    boardWith({
      lane: {
        ...EMPTY_BOARD.lane,
        parallel: { on, lanes, taskLanes, weave: { queue: ['q1', 'q2'], current: { taskId: 'w1', kind: 'landing' }, held: [] } },
      },
    });
  const two = parallel([{ taskId: 'a', summary: 'A' }, { taskId: 'b' }]);
  const split = (frame = { width: 900, height: 700 }) => layoutFor(frame, PARALLEL_ROWS);

  it('splits under "being worked on" into one card per lane, idle ones included, and merges at the weaver', () => {
    const layout = split();
    const nodes = flowLaneNodes(two, layout);
    expect(nodes.map(n => n.id)).toEqual(['lane:1', 'lane:2', 'lane:3', 'weave']);
    expect(nodes.slice(0, 3).map(n => n.type === 'lane' && [n.data.taskId, n.data.summary])).toEqual([
      ['a', 'A'],
      ['b', undefined],
      [undefined, undefined],
    ]);
    const stops = new Map(flowNodes(two, layout).map(n => [n.id, n.position.y]));
    const laneY = nodes[0]!.position.y;
    const weaveY = nodes[3]!.position.y;
    expect(new Set(nodes.slice(0, 3).map(n => n.position.y))).toEqual(new Set([laneY]));
    expect(stops.get('active')!).toBeLessThan(laneY);
    expect(laneY).toBeLessThan(weaveY);
    expect(weaveY).toBeLessThan(stops.get('validating')!);
  });

  it('lane cards do not overlap', () => {
    for (const frame of [{ width: 900, height: 700 }, { width: 360, height: 900 }]) {
      const lanes = flowLaneNodes(two, split(frame)).filter(n => n.type === 'lane');
      for (let i = 1; i < lanes.length; i++) {
        const prev = lanes[i - 1]!;
        expect(lanes[i]!.position.x).toBeGreaterThanOrEqual(prev.position.x + (prev.type === 'lane' ? prev.data.width : 0));
      }
    }
  });

  it('wires worked-on → each lane → weaver → checked, replacing the direct arrow', () => {
    const layout = split();
    const ids = [...flowEdges(two, layout), ...flowLaneEdges(two, layout)].map(e => e.id);
    expect(ids).not.toContain('active->validating');
    for (const l of ['lane:1', 'lane:2', 'lane:3']) {
      expect(ids).toContain(`active->${l}`);
      expect(ids).toContain(`${l}->weave`);
    }
    expect(ids).toContain('weave->validating');
  });

  it('draws nothing and keeps the direct arrow when parallel is off', () => {
    const layout = layoutFor({ width: 900, height: 700 });
    expect(flowLaneNodes(parallel([{ taskId: 'a' }], false), layout)).toEqual([]);
    expect(flowLaneNodes(boardWith({}), layout)).toEqual([]);
    expect(flowLaneEdges(boardWith({}), layout)).toEqual([]);
    expect(flowEdges(boardWith({}), layout).map(e => e.id)).toContain('active->validating');
  });
});
