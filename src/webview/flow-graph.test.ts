import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { BoardAgent, BoardSnapshot, BoardTask } from '../shared/protocol.ts';
import { EMPTY_BOARD } from '../shared/empty-board.ts';
import {
  FLOW_LINKS,
  FLOW_STOPS,
  type FlowLayout,
  flowEdges,
  flowNodes,
  flowSummary,
  layoutFor,
  linkHandles,
  stopOfTask,
  stopPosition,
  tasksAtStop,
} from './flow-graph.ts';
import { COUNT_GROUPS } from './useBoard.ts';

/**
 * THE FLOW BOARD IS THE SAME BOARD — that is the whole claim, and everything here checks it.
 *
 * It invents no numbers (every stop reads a `BoardCounts` key), it tells "not read" from zero the
 * way the counts grid does, it puts every task somewhere, and the arrows between the stops are a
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

  it('says the same things the counts grid says, word for word', () => {
    // Two surfaces over one set of numbers that describe them differently are two different
    // stories about the same tracker.
    const grid = new Map(
      COUNT_GROUPS.flatMap(g => g.items).map(i => [i.key, { label: i.label, hint: i.hint }]),
    );
    for (const stop of FLOW_STOPS) {
      const item = grid.get(stop.key);
      expect(item, `${stop.key} is on the flow board but not in the counts grid`).toBeDefined();
      expect(stop.label).toBe(item?.label);
      expect(stop.hint).toBe(item?.hint);
    }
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

  it('says how many questions are behind the tasks that wait on you', () => {
    const board = boardWith({ counts: { ...EMPTY_BOARD.counts, parked: 2, questions: 3 } });
    const parked = flowNodes(board, WIDE).find(n => n.id === 'parked');
    // Two tasks, three questions: one task can carry several, and the numbers are not the same fact.
    expect(parked?.data.also).toBe('3 questions to answer');
  });

  it('gives each stop its own place, so no two land on top of each other', () => {
    const seen = new Set(flowNodes(boardWith({}), WIDE).map(n => `${n.position.x},${n.position.y}`));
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

  it('animates an arrow only when work is really moving along it', () => {
    const still = flowEdges(boardWith({ counts: { ...EMPTY_BOARD.counts, open: 9 } }), WIDE);
    // Nine tasks ready and no worker to take them is a STOPPED board, and it has to look stopped.
    expect(still.find(e => e.id === 'open->active')?.animated).toBe(false);

    const running = flowEdges(
      boardWith({
        counts: { ...EMPTY_BOARD.counts, open: 9 },
        agents: [agent('task', true)],
      }),
      WIDE,
    );
    expect(running.find(e => e.id === 'open->active')?.animated).toBe(true);
  });

  it('never animates a way back', () => {
    const edges = flowEdges(
      boardWith({
        counts: { ...EMPTY_BOARD.counts, parked: 3, validating: 2, open: 1 },
        agents: [agent('task', true), agent('validate', true)],
      }),
      WIDE,
    );
    for (const edge of edges.filter(e => e.data.back)) expect(edge.animated).toBe(false);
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

  it('spends the width the canvas has, instead of leaving it empty', () => {
    // Vue Flow's own fit, arithmetic for arithmetic: it takes the smaller of the two axes, each
    // measured after that side's padding has been taken off. `fill` is then the share of the
    // canvas's width the graph is actually painted on — the number that was 0.30 before this.
    const painted = (canvas: { height: number; width: number }) => {
      const layout = layoutFor(canvas);
      const pad = (side: keyof FlowLayout['fitPadding']) =>
        Number.parseFloat(layout.fitPadding[side]);
      const xs = FLOW_STOPS.map(s => stopPosition(s, layout).x);
      const ys = FLOW_STOPS.map(s => stopPosition(s, layout).y);
      const graphWidth = Math.max(...xs) - Math.min(...xs) + layout.width;
      const graphHeight = Math.max(...ys) - Math.min(...ys) + layout.height;
      const zoom = Math.min(
        (canvas.width - pad('left') - pad('right')) / graphWidth,
        (canvas.height - pad('top') - pad('bottom')) / graphHeight,
      );
      return { fill: (graphWidth * zoom) / canvas.width, zoom };
    };

    // A wide editor panel — where the graph used to paint 30% of the width at zoom 0.73, and a
    // 12px label came out at 8.7px.
    const wide = painted({ height: 720, width: 1058 });
    expect(wide.fill).toBeGreaterThan(0.85);
    expect(wide.zoom).toBeGreaterThan(0.85);
    // The activity-bar side panel at its narrowest, which none of this may make worse: it was 0.71
    // of the width at zoom 0.50. Nothing is legible at that zoom in either version — 300px cannot
    // hold two 172px cards and the arrow label between them — but it must not go backwards.
    const column = painted({ height: 800, width: 300 });
    expect(column.fill).toBeGreaterThan(0.8);
    expect(column.zoom).toBeGreaterThan(0.52);
    // A short, very wide canvas is the one shape that keeps a real margin, and deliberately: the
    // only thing left to spend the width on there is a 700px-wide card, which buys no legibility
    // at all. Half the canvas rather than a third, and the whole graph still in view.
    expect(painted({ height: 480, width: 1400 }).fill).toBeGreaterThan(0.55);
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
  it('counts what is left, not what a lane happens to hold', () => {
    expect(
      flowSummary({ ...EMPTY_BOARD.counts, remaining: 12, open: 9, active: 1, validating: 2 }),
    ).toBe("12 tasks not finished — 9 ready to pick up, 3 in a worker's hands.");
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
