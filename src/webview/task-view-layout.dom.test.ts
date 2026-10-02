// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen } from '@testing-library/vue';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { nextTick } from 'vue';
import type { BoardSnapshot, BoardTask } from '../shared/protocol.ts';
import { EMPTY_BOARD } from '../shared/empty-board.ts';

vi.stubGlobal('acquireVsCodeApi', () => ({ postMessage: () => {} }));
Element.prototype.scrollIntoView = () => {};

const { boardReady } = await import('./boot');
const { focusedTaskId } = await import('./nav');
const { default: TaskRow } = await import('./components/TaskRow.vue');
const { default: TasksTab } = await import('./components/TasksTab.vue');

/**
 * THE OPEN TASK READS TOP DOWN (user message msg:l3gekf9z0qqu92ve9tml): the description comes right
 * after the summary, every list section folds from its heading and starts folded (user message
 * msg:meucaia5glp8h11v15xz), and the parent and subtasks are
 * listed by summary, each opening that task.
 */
const full: BoardTask = {
  id: 'task1',
  ask: 'The body the task was filed with',
  summary: 'The task in one line',
  state: 'open',
  verify: 'The done-when line',
  acs: ['First criterion'],
  questions: [{ id: 'q1', ask: 'A question for the user' }],
  notes: [{ id: 'n1', text: 'A note somebody added', measuredThen: false }],
  messages: [{ id: 'm1', text: 'The message that filed it', triaged: true }],
  attachments: [{ id: 'a1', name: 'shot.txt', mime: 'text/plain', size: 12 }],
  workLog: [{ kind: 'progress', text: 'A line a worker logged' }],
  parent: { id: 'par1', summary: 'The parent task' },
  subtasks: [
    { id: 'kid1', summary: 'The first subtask' },
    { id: 'kid2', summary: 'The second subtask' },
  ],
};

/** The folding heading of the section whose label starts with `label`. */
const toggle = (label: RegExp) =>
  screen
    .getAllByRole('button')
    .find(b => b.hasAttribute('aria-expanded') && label.test(b.textContent?.trim() ?? '')) as HTMLElement;

const before = (a: Node, b: Node) => !!(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING);

afterEach(() => {
  cleanup();
  boardReady.value = false;
  focusedTaskId.value = null;
});

describe('the open task card', () => {
  const open = () => render(TaskRow, { props: { task: full, focused: true, send: () => {} } });

  it('shows the description before done-when, the criteria, the notes and the attachments', () => {
    open();
    const body = toggle(/^▸\s*Description/);
    expect(body).toBeTruthy();
    for (const later of [
      screen.getByText('Done when'),
      toggle(/^▸\s*Acceptance criteria/),
      toggle(/^▸\s*Context added/),
      toggle(/^▸\s*Attachments/),
    ]) {
      expect(later).toBeTruthy();
      expect(before(body, later)).toBe(true);
    }
  });

  it('places the originating message above the acceptance criteria', () => {
    open();
    expect(before(toggle(/^▸\s*Originating message/), toggle(/^▸\s*Acceptance criteria/))).toBe(true);
  });

  it('starts every section folded', () => {
    open();
    const sections = screen.getAllByRole('button').filter(b => /^(Fold|Show) this section/.test(b.title));
    expect(sections.length).toBeGreaterThanOrEqual(8);
    for (const heading of sections) expect(heading.getAttribute('aria-expanded')).toBe('false');
  });

  it.each([
    [/Description/, 'The body the task was filed with'],
    [/Parent and 2 subtasks/, 'The first subtask'],
    [/Acceptance criteria/, 'First criterion'],
    [/Questions/, 'A question for the user'],
    [/Context added/, 'A note somebody added'],
    [/Originating message/, 'The message that filed it'],
    [/Attachments/, 'shot.txt'],
    [/Work log/i, 'A line a worker logged'],
  ])('unfolds and folds the %s section', async (label, content) => {
    open();
    const heading = toggle(new RegExp(`^▸\\s*${label.source}`, label.flags));
    expect(heading.getAttribute('aria-expanded')).toBe('false');
    expect(screen.queryAllByText(content)).toHaveLength(0);

    await fireEvent.click(heading);
    expect(heading.getAttribute('aria-expanded')).toBe('true');
    expect(screen.queryAllByText(content).length).toBeGreaterThan(0);

    await fireEvent.click(heading);
    expect(heading.getAttribute('aria-expanded')).toBe('false');
    expect(screen.queryAllByText(content)).toHaveLength(0);
  });

  it('lists the parent and each subtask by summary', async () => {
    open();
    await fireEvent.click(toggle(/Parent and 2 subtasks/));
    expect(screen.getByRole('button', { name: 'Open part of task: The parent task' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Open subtask task: The first subtask' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Open subtask task: The second subtask' })).toBeTruthy();
  });
});

describe('the linked tasks on the open card', () => {
  const linkedCard: BoardTask = {
    ...full,
    linked: 3,
    links: [
      { id: 'blk1', summary: 'The open blocker', kind: 'blocker' },
      { id: 'blk2', summary: 'The finished blocker', kind: 'blocker', done: true },
      { id: 'rel1', summary: 'The related task', kind: 'related' },
    ],
  };

  it('lists every task the linked pill counts, by summary and how it is linked', async () => {
    render(TaskRow, { props: { task: linkedCard, focused: true, send: () => {} } });
    await fireEvent.click(toggle(/Linked tasks \(3\)/));
    expect(screen.getByRole('button', { name: 'Open waits on task: The open blocker' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Open waited on, done task: The finished blocker' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Open related task: The related task' })).toBeTruthy();
  });

  it('opens the pressed link in the task view, a finished one included', async () => {
    render(TaskRow, { props: { task: linkedCard, focused: true, send: () => {} } });
    await fireEvent.click(toggle(/Linked tasks \(3\)/));
    await fireEvent.click(screen.getByRole('button', { name: 'Open waited on, done task: The finished blocker' }));
    expect(focusedTaskId.value).toBe('blk2');
  });

  it('has no linked section when nothing is linked', () => {
    render(TaskRow, { props: { task: full, focused: true, send: () => {} } });
    expect(toggle(/Linked tasks/)).toBeUndefined();
  });
});

describe('a listed parent or subtask on the Tasks tab', () => {
  const snapshot: BoardSnapshot = {
    ...EMPTY_BOARD,
    tasks: [
      { id: 'par1', ask: 'Parent body', summary: 'The parent task', state: 'open', subtasks: [{ id: 'kid1', summary: 'The child task' }] },
      { id: 'kid1', ask: 'Child body', summary: 'The child task', state: 'open', parent: { id: 'par1', summary: 'The parent task' } },
    ],
  };

  /** The header button of the task whose summary is `summary` — the one that says it is open. */
  const header = (summary: string) =>
    Array.from(document.querySelectorAll<HTMLElement>('button[aria-expanded]')).find(
      b => /^(Collapse|Expand) this task/.test(b.title) && b.title.includes(summary),
    );

  it.each([
    ['parent', 'kid1', 'Open part of task: The parent task', 'The parent task'],
    ['subtask', 'par1', 'Open subtask task: The child task', 'The child task'],
  ])('opens the %s in the task view when pressed', async (_kind, from, link, target) => {
    boardReady.value = true;
    focusedTaskId.value = from;
    render(TasksTab, { props: { snapshot, send: () => undefined } });
    await nextTick();
    expect(header(target)?.getAttribute('aria-expanded')).toBe('false');

    await fireEvent.click(toggle(/Parent|Subtask/));
    await fireEvent.click(screen.getByRole('button', { name: link }));
    await nextTick();
    await nextTick();

    expect(header(target)?.getAttribute('aria-expanded')).toBe('true');
  });
});
