import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { BoardAgent, BoardSnapshot, BoardTask } from '../shared/protocol.ts';
import { EMPTY_BOARD } from '../shared/empty-board.ts';
import {
  FLOW_LINKS,
  FLOW_STOPS,
  flowEdges,
  flowNodes,
  flowSummary,
  LAYOUT,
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
    const byKey = Object.fromEntries(flowNodes(board).map(n => [n.id, n.data.count]));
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
    const nodes = flowNodes(boardWith({}));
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
    const workers = Object.fromEntries(flowNodes(board).map(n => [n.id, n.data.workers]));
    expect(workers.active).toBe(1);
    expect(workers.triaging).toBe(1);
    expect(workers.validating).toBe(1);
    expect(workers.open).toBe(0);
  });

  it('says how many questions are behind the tasks that wait on you', () => {
    const board = boardWith({ counts: { ...EMPTY_BOARD.counts, parked: 2, questions: 3 } });
    const parked = flowNodes(board).find(n => n.id === 'parked');
    // Two tasks, three questions: one task can carry several, and the numbers are not the same fact.
    expect(parked?.data.also).toBe('3 questions to answer');
  });

  it('gives each stop its own place, so no two land on top of each other', () => {
    const seen = new Set(flowNodes(boardWith({})).map(n => `${n.position.x},${n.position.y}`));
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
    const nodes = flowNodes(boardWith({ tasks }));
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
    for (let i = 0; i < FLOW_LINKS.length; i++) {
      for (const l of FLOW_LINKS) if (reached.has(l.from)) reached.add(l.to);
    }
    expect(reached.has('doneSession')).toBe(true);
  });

  it('animates an arrow only when work is really moving along it', () => {
    const still = flowEdges(boardWith({ counts: { ...EMPTY_BOARD.counts, open: 9 } }));
    // Nine tasks ready and no worker to take them is a STOPPED board, and it has to look stopped.
    expect(still.find(e => e.id === 'open->active')?.animated).toBe(false);

    const running = flowEdges(
      boardWith({
        counts: { ...EMPTY_BOARD.counts, open: 9 },
        agents: [agent('task', true)],
      }),
    );
    expect(running.find(e => e.id === 'open->active')?.animated).toBe(true);
  });

  it('never animates a way back', () => {
    const edges = flowEdges(
      boardWith({
        counts: { ...EMPTY_BOARD.counts, parked: 3, validating: 2, open: 1 },
        agents: [agent('task', true), agent('validate', true)],
      }),
    );
    for (const edge of edges.filter(e => e.data.back)) expect(edge.animated).toBe(false);
  });

  it('draws a way back as an exception and a step forward as the rule', () => {
    const edges = flowEdges(boardWith({}));
    const back = edges.find(e => e.id === 'parked->open');
    const forward = edges.find(e => e.id === 'open->active');
    expect(back?.style.strokeDasharray).toBeTruthy();
    expect(forward?.style.strokeDasharray).toBeUndefined();
    expect(edges.every(e => e.markerEnd === 'arrowclosed')).toBe(true);
  });

  it('takes the short way round between two stops', () => {
    const at = (key: string) => FLOW_STOPS.find(s => s.key === key)!;
    // A step along the pipeline is a step DOWN: out of the bottom edge, into the top.
    expect(linkHandles(at('open'), at('active'))).toEqual({
      sourceHandle: 'b-s',
      targetHandle: 't-t',
    });
    // Out to the branch column beside the stage, and back in from it.
    expect(linkHandles(at('active'), at('parked'))).toEqual({
      sourceHandle: 'r-s',
      targetHandle: 'l-t',
    });
    expect(linkHandles(at('blocked'), at('open'))).toEqual({
      sourceHandle: 'l-s',
      targetHandle: 'r-t',
    });
    // All the way back up the pipeline: around the left of everything, not through it.
    expect(linkHandles(at('validating'), at('open'))).toEqual({
      sourceHandle: 'l-s',
      targetHandle: 'l-t',
    });
  });

  it('runs downwards and stays narrow enough for the side panel', () => {
    const at = (key: string) => FLOW_STOPS.find(s => s.key === key)!;
    // The pipeline is the Y axis. A stage further along is BELOW the one before it, never beside.
    expect(stopPosition(at('active')).y).toBeGreaterThan(stopPosition(at('open')).y);
    expect(stopPosition(at('active')).x).toBe(stopPosition(at('open')).x);
    // The one sideways move there is: the branch column, at the same height as its stage.
    expect(stopPosition(at('parked')).x).toBeGreaterThan(stopPosition(at('active')).x);
    expect(stopPosition(at('parked')).y).toBe(stopPosition(at('active')).y);
    // The channel between the two columns is where the arrows between them write their label, and
    // at 28px they wrote it through the side of both cards instead.
    expect(LAYOUT.x - LAYOUT.width).toBeGreaterThanOrEqual(80);
    // Two cards and that one channel wide, and much taller than wide — the panel's own shape.
    const width = Math.max(...FLOW_STOPS.map(s => stopPosition(s).x)) + LAYOUT.width;
    const height = Math.max(...FLOW_STOPS.map(s => stopPosition(s).y)) + LAYOUT.height;
    expect(width).toBeLessThanOrEqual(LAYOUT.width * 2 + (LAYOUT.x - LAYOUT.width));
    expect(height).toBeGreaterThan(width * 1.5);
  });

  it('gives the canvas the height that shape needs', () => {
    const template = readFileSync(new URL('./components/FlowTab.vue', import.meta.url), 'utf8');
    expect(template).toContain('h-[54vh] lg:h-[78vh] min-h-[380px]');
  });

  it('points every arrow at a handle the node really renders', () => {
    const template = readFileSync(new URL('./components/FlowTab.vue', import.meta.url), 'utf8');
    for (const edge of flowEdges(boardWith({}))) {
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
