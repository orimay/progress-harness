// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen, within } from '@testing-library/vue';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { nextTick } from 'vue';
import type { BoardSnapshot } from '../shared/protocol.ts';
import { EMPTY_BOARD } from '../shared/empty-board.ts';

vi.stubGlobal('acquireVsCodeApi', () => ({ postMessage: () => undefined }));

const { boardReady } = await import('./boot');
const { activeTab, focusedTaskId, resetFolderTabs } = await import('./nav');
const { default: QuestionsTab } = await import('./components/QuestionsTab.vue');
const { default: TasksTab } = await import('./components/TasksTab.vue');

/**
 * USER, 2026-10-20: _"<project> has one open question. But I can not recover the context
 * where I asked it. Maybe there was a task, maybe an attachment. Maybe another question. … I need
 * to be able to travel the context"_. Each open question shows its task, the words and files the
 * task came from, the task's other open questions, and a way back from the task.
 */

const snapshot: BoardSnapshot = {
  ...EMPTY_BOARD,
  connected: true,
  root: '/work/a',
  tasks: [
    {
      id: 'tasklayout01',
      ask: 'Rework the sidebar layout',
      summary: 'Rework the sidebar',
      state: 'blocked',
      stateRaw: 'questions',
      origin: 'user',
      messages: [{ id: 'msg0001', text: 'the sidebar looks wrong, see screenshot', triaged: true }],
      attachments: [{ id: 'att0001', name: 'sidebar.png', mime: 'image/png', size: 68 }],
    },
    {
      id: 'taskchild001',
      ask: 'Pick a colour for the badge',
      summary: 'Pick badge colour',
      state: 'blocked',
      stateRaw: 'questions',
      origin: 'claude',
      parent: { id: 'taskparent01', summary: 'Badge redesign' },
    },
  ],
  questions: [
    {
      id: 'qlayout',
      taskId: 'tasklayout01',
      ask: 'Which layout should the sidebar use?',
      askedAt: '2026-10-20T01:00:00.000Z',
      missingAttachments: ['att9999'],
    },
    { id: 'qwidth1', taskId: 'tasklayout01', ask: 'How wide may it get?', askedAt: '2026-10-20T02:00:00.000Z' },
    { id: 'qcolour', taskId: 'taskchild001', ask: 'Red or blue?', askedAt: '2026-10-20T03:00:00.000Z' },
    { id: 'qorphan', taskId: 'taskgone0001', ask: 'Keep the old flag?', askedAt: '2026-10-20T04:00:00.000Z' },
  ],
};

const card = (ask: string) => screen.getByRole('article', { name: `Question: ${ask}` });

afterEach(() => {
  cleanup();
  boardReady.value = false;
  resetFolderTabs();
});

describe('an open question shows the context it was asked in', () => {
  it('names the message the task came from and its files, a deleted file by id', () => {
    boardReady.value = true;
    render(QuestionsTab, { props: { snapshot, send: () => {} } });
    const layout = within(card('Which layout should the sidebar use?'));
    expect(layout.getByText('the sidebar looks wrong, see screenshot')).toBeTruthy();
    expect(within(layout.getByRole('list', { name: 'Attachments (1)' })).getByText('sidebar.png')).toBeTruthy();
    expect(layout.getByText(/att9999/).textContent).toMatch(/no longer exists/);
  });

  it('says a task Claude filed came from no message, and links the task it is part of', async () => {
    boardReady.value = true;
    render(QuestionsTab, { props: { snapshot, send: () => {} } });
    const colour = within(card('Red or blue?'));
    expect(colour.getByText(/Filed by Claude/)).toBeTruthy();
    await fireEvent.click(colour.getByRole('button', { name: 'Open the task it is part of: Badge redesign' }));
    expect(activeTab.value).toBe('tasks');
    expect(focusedTaskId.value).toBe('taskparent01');
  });

  it('a task missing from the board is still named by id and still opens', async () => {
    boardReady.value = true;
    render(QuestionsTab, { props: { snapshot, send: () => {} } });
    const orphan = within(card('Keep the old flag?'));
    await fireEvent.click(orphan.getByRole('button', { name: /Open the task this question is about: taskgone0001/ }));
    expect(focusedTaskId.value).toBe('taskgone0001');
  });
});

describe('from a question the reader travels its context and back', () => {
  it('jumps to the other open question on the same task, and lists none of another task’s', async () => {
    boardReady.value = true;
    render(QuestionsTab, { props: { snapshot, send: () => {} } });
    const layout = within(card('Which layout should the sidebar use?'));
    expect(layout.queryByRole('button', { name: /Red or blue/ })).toBeNull();
    await fireEvent.click(layout.getByRole('button', { name: 'Go to the other question on this task: How wide may it get?' }));
    await nextTick();
    expect(document.activeElement).toBe(card('How wide may it get?'));
    // A task with one question offers no sibling list at all.
    expect(within(card('Red or blue?')).queryByText(/Other questions on this task/)).toBeNull();
  });

  it('opens the task, then returns to the same question from the Tasks tab', async () => {
    boardReady.value = true;
    render(QuestionsTab, { props: { snapshot, send: () => {} } });
    await fireEvent.click(
      within(card('How wide may it get?')).getByRole('button', {
        name: 'Open the task this question is about: Rework the sidebar',
      }),
    );
    expect(activeTab.value).toBe('tasks');
    expect(focusedTaskId.value).toBe('tasklayout01');
    cleanup();

    render(TasksTab, { props: { snapshot, send: () => {} } });
    await fireEvent.click(screen.getByRole('button', { name: 'Back to the question: How wide may it get?' }));
    expect(activeTab.value).toBe('questions');
    cleanup();

    render(QuestionsTab, { props: { snapshot, send: () => {} } });
    await nextTick();
    expect(document.activeElement).toBe(card('How wide may it get?'));
  });

  it('offers no way back when the task was opened from somewhere else', () => {
    boardReady.value = true;
    focusedTaskId.value = 'tasklayout01';
    activeTab.value = 'tasks';
    render(TasksTab, { props: { snapshot, send: () => {} } });
    expect(screen.queryByRole('button', { name: /^Back to the question/ })).toBeNull();
  });
});
