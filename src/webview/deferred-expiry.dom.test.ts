// @vitest-environment happy-dom
import type { Surreal } from 'surrealdb';
import { cleanup, render, screen } from '@testing-library/vue';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BoardTask } from '../shared/protocol.ts';
import { boardTaskOf, relationsOf } from '../extension/guide.ts';
import { ArgvKind } from '../tracker/argv.ts';
import { readBoard } from '../tracker/db/board-read.ts';
import { createMemDb } from '../tracker/db/engine.ts';
import { insertTask } from '../tracker/db/tasks.ts';
import { shortId } from '../tracker/display.ts';
import { runStep } from '../tracker/step.ts';
import { groupTasksForList } from './task-order.ts';

vi.stubGlobal('acquireVsCodeApi', () => ({ postMessage: () => {} }));
const { default: TaskRow } = await import('./components/TaskRow.vue');

/**
 * USER REPORT (msg 295y5cw8kalthwl7tgo8): at 10:52 the board still showed a task "deferred until
 * 09:00". Its deferral was for 09:00 two days later; the badge printed the time without the date.
 * Once a deferral's time has passed, the board lists the task unblocked in its original place.
 */

const NO_EMBED = { embedding: Array.from({ length: 384 }, () => 0) };
const HOUR = 3_600_000;

let db: Surreal;
beforeEach(async () => {
  ({ db } = await createMemDb(`deferred_expiry_${Date.now()}_${Math.random().toString(36).slice(2)}`));
});
afterEach(async () => {
  cleanup();
  vi.useRealTimers();
  await db.close();
});

/** The board's list as painted: each group's label and the asks under it, top to bottom. */
async function listed(): Promise<[string, string[]][]> {
  const board = await readBoard(db);
  const relations = relationsOf(board.tasks, board.related, board.finishedChildren);
  return groupTasksForList(board.tasks.map(t => boardTaskOf(t, board, relations))).map(g => [
    g.label,
    g.tasks.map(t => t.ask),
  ]);
}

describe('a deferral whose time has passed', () => {
  it('lists the task unblocked, back in its original place', async () => {
    const first = await insertTask(db, { title: 'First', summary: 'First' }, NO_EMBED);
    for (const title of ['Second', 'Third']) await insertTask(db, { title, summary: title }, NO_EMBED);
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const until = new Date(Date.now() + HOUR).toISOString();
    await runStep(
      db,
      JSON.stringify({ page: 'defer', task: shortId(first.id), until, reason: 'x', next: 'n' }),
      ArgvKind.requests,
    );
    log.mockRestore();
    expect(await listed()).toEqual([
      ['Open', ['Second', 'Third']],
      ['Blocked', ['First']],
    ]);

    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.now() + 2 * HOUR);
    expect(await listed()).toEqual([['Open', ['First', 'Second', 'Third']]]);
  });
});

describe('the deferral badge', () => {
  const task = (until: Date): BoardTask => ({
    id: 'd3f3rr3dtask0000000',
    ask: 'Waits',
    state: 'open',
    deferred: { until: until.toISOString(), reason: 'x' },
  });

  it('names the day when the deferral ends on another day', () => {
    const until = new Date(Date.now() + 48 * HOUR);
    render(TaskRow, { props: { task: task(until), send: () => {} } });
    const day = until.toLocaleString([], { month: 'short', day: 'numeric' });
    expect(screen.getByText(/^deferred until/).textContent).toContain(day);
  });

  it('shows only the time when the deferral ends today', () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(2026, 9, 4, 8, 0));
    const until = new Date(2026, 9, 4, 9, 0);
    render(TaskRow, { props: { task: task(until), send: () => {} } });
    const time = until.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
    expect(screen.getByText(/^deferred until/).textContent).toBe(`deferred until ${time}`);
  });

  it('shows an evening deferral in 24-hour time, never as 07:00 PM', () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(2026, 9, 4, 7, 17));
    render(TaskRow, { props: { task: task(new Date(2026, 9, 4, 19, 0)), send: () => {} } });
    expect(screen.getByText(/^deferred until/).textContent).toBe('deferred until 19:00');
  });
});
