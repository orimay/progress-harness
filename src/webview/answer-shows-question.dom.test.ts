// @vitest-environment happy-dom
import { cleanup, render, screen, within } from '@testing-library/vue';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { BoardAnsweredQuestion, BoardNote } from '../shared/protocol.ts';

vi.stubGlobal('acquireVsCodeApi', () => ({ postMessage: () => {} }));

const { EMPTY_BOARD } = await import('../shared/empty-board.ts');
const { boardReady } = await import('./boot');
const { default: NoteCard } = await import('./components/NoteCard.vue');
const { default: QuestionsTab } = await import('./components/QuestionsTab.vue');

/**
 * USER, 2026-10-18: _"When I ask questions and get answers, I want to be able to see my question
 * with attachments, if any"_. Both answer surfaces paint the question and the files sent with it.
 */

const FILE = { id: 'att0001', name: 'sidebar.png', mime: 'image/png', size: 68 };

afterEach(() => {
  cleanup();
  boardReady.value = false;
});

describe('the Answers tab card shows the question behind the answer', () => {
  it('paints the user’s own message and its file under "You asked"', () => {
    const note: BoardNote = {
      id: 'n000001',
      ask: 'Why blank sidebar',
      answer: 'a stale bundle',
      messages: [{ id: 'msg0001', text: 'why is the sidebar blank?', triaged: true }],
      attachments: [FILE],
    };
    render(NoteCard, { props: { note } });
    expect(screen.getByText('why is the sidebar blank?')).toBeTruthy();
    expect(screen.queryByText('Why blank sidebar')).toBeNull();
    const files = screen.getByRole('list', { name: 'Attachments (1)' });
    expect(within(files).getByText('sidebar.png')).toBeTruthy();
  });

  it('falls back to the recorded ask, with no file list, when no message is linked', () => {
    render(NoteCard, { props: { note: { id: 'n000002', ask: 'loose ask', answer: 'loose answer' } } });
    expect(screen.getByText('loose ask')).toBeTruthy();
    expect(screen.queryByRole('list', { name: /^Attachments/ })).toBeNull();
  });
});

describe('the Questions tab’s answered list shows the files sent with an answer', () => {
  it('paints the question, the answer and the attached file', () => {
    boardReady.value = true;
    const answered: BoardAnsweredQuestion = {
      id: 'qfiles1',
      taskId: 'task0001',
      taskTitle: 'pick a layout',
      ask: 'which layout?',
      answer: 'this one',
      answeredAt: '2026-10-18T04:00:00.000Z',
      attachments: [{ ...FILE, name: 'layout.png' }],
    };
    render(QuestionsTab, {
      props: { snapshot: { ...EMPTY_BOARD, connected: true, answeredQuestions: [answered] }, send: () => {} },
    });
    expect(screen.getByText('which layout?')).toBeTruthy();
    expect(screen.getByText('this one')).toBeTruthy();
    const files = screen.getByRole('list', { name: 'Attachments (1)' });
    expect(within(files).getByText('layout.png')).toBeTruthy();
  });
});
