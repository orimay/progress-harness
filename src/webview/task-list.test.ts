import { describe, expect, it } from 'vitest';
import type { BoardFinishedTask, BoardTask } from '../shared/protocol.ts';
import { EMPTY_LIST_FILTER, filterListed, listFilterIsActive, listTasks } from './task-list';

const live = (id: string, extra: Partial<BoardTask> = {}): BoardTask => ({
  id,
  ask: `ask ${id}`,
  state: 'open',
  ...extra,
});
const done = (id: string, completedAt: string, extra: Partial<BoardFinishedTask> = {}) => ({
  id,
  ask: `ask ${id}`,
  completedAt,
  origin: 'claude' as const,
  ...extra,
});

const ids = (rows: { id: string }[]) => rows.map(r => r.id);

describe('listTasks', () => {
  it('puts unfinished tasks first, then done ones by completion date, newest first', () => {
    const rows = listTasks(
      [live('l-old', { createdAt: '2026-09-01T00:00:00Z' }), live('l-new', { createdAt: '2026-09-20T00:00:00Z' })],
      [
        done('d-mid', '2026-09-10T00:00:00Z'),
        done('d-new', '2026-09-25T00:00:00Z'),
        done('d-old', '2026-08-01T00:00:00Z'),
      ],
    );
    expect(ids(rows)).toEqual(['l-new', 'l-old', 'd-new', 'd-mid', 'd-old']);
  });

  it('holds only the rows it is given: an archived task is in neither set, so it is not listed', () => {
    const rows = listTasks([live('a')], [done('b', '2026-09-01T00:00:00Z')]);
    expect(ids(rows)).toEqual(['a', 'b']);
  });

  it('lists an archived row, when one was sent, in the archived state', () => {
    const rows = listTasks([], [done('a', '2026-09-01T00:00:00Z', { archived: true })]);
    expect(rows.map(r => r.state)).toEqual(['archived']);
  });

  it('marks a task a parent when any live or done task names it', () => {
    const rows = listTasks(
      [live('p1'), live('c1', { parent: { id: 'p1', summary: 'p1' } }), live('p2'), live('solo')],
      [done('c2', '2026-09-01T00:00:00Z', { parent: 'p2' })],
    );
    const parent = Object.fromEntries(rows.map(r => [r.id, r.isParent]));
    expect(parent).toEqual({ p1: true, c1: false, p2: true, solo: false, c2: false });
  });
});

describe('filterListed', () => {
  const rows = listTasks(
    [
      live('mine', { summary: 'Fix the login bug', origin: 'user' }),
      live('kid', { summary: 'Write the test', origin: 'user', parent: { id: 'mine', summary: '' } }),
    ],
    [done('theirs', '2026-09-01T00:00:00Z', { summary: 'Rename a helper', ask: 'LOGIN helper' })],
  );

  it('narrows by words in the summary or the ask, ignoring case', () => {
    expect(ids(filterListed(rows, { ...EMPTY_LIST_FILTER, query: 'login' }))).toEqual(['mine', 'theirs']);
  });

  it('narrows by who started the task', () => {
    expect(ids(filterListed(rows, { ...EMPTY_LIST_FILTER, origin: 'user' }))).toEqual(['mine', 'kid']);
    expect(ids(filterListed(rows, { ...EMPTY_LIST_FILTER, origin: 'claude' }))).toEqual(['theirs']);
  });

  it('narrows by whether the task has subtasks', () => {
    expect(ids(filterListed(rows, { ...EMPTY_LIST_FILTER, parent: true }))).toEqual(['mine']);
    expect(ids(filterListed(rows, { ...EMPTY_LIST_FILTER, parent: false }))).toEqual(['kid', 'theirs']);
  });

  it('combines the filters and reports whether any is on', () => {
    const f = { query: 'login', origin: 'user' as const, parent: true };
    expect(ids(filterListed(rows, f))).toEqual(['mine']);
    expect(listFilterIsActive(f)).toBe(true);
    expect(listFilterIsActive(EMPTY_LIST_FILTER)).toBe(false);
  });
});
