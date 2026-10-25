// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen, within } from '@testing-library/vue';
import { nextTick } from 'vue';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { followUpWords } from '../extension/capture-intent.ts';
import { parseNoteFollowUp } from '../shared/follow-up.ts';
import type { BoardNote, BoardTask } from '../shared/protocol.ts';

vi.stubGlobal('acquireVsCodeApi', () => ({ postMessage: () => {} }));

const { EMPTY_BOARD } = await import('../shared/empty-board.ts');
const { boardReady } = await import('./boot');
const { default: AnswersTab } = await import('./components/AnswersTab.vue');
const { activeTab, resetFolderTabs } = await import('./nav');
const { default: TaskRow } = await import('./components/TaskRow.vue');

/**
 * USER, 2026-10-21 (msg:bxtzx6n2fc5ttfa03xx1): after a reload a follow-up showed no sign of what it
 * replied to or whether files came with it. The thread below is the real one, from note n5zs34j.
 */

const ASK =
  "I still see the 'No answer yet' error even though the harness is working the whole time. Wrong error? Wrong to have the error?";
const ANSWER = [
  'Mostly wrong to have it. The banner fired after 35s without a reply.',
  '',
  'What changed:',
  '- The extension now replies at once with "got it".',
].join('\n');
const WORDS =
  'I reloaded the harness, yet I can not see the context where I asked this question.';
const TEXT = followUpWords(WORDS, { id: 'n5zs34j', ask: ASK, answer: ANSWER });

afterEach(() => {
  cleanup();
  boardReady.value = false;
});

describe('parseNoteFollowUp', () => {
  it('reads back exactly what followUpWords wrote', () => {
    expect(parseNoteFollowUp(TEXT)).toEqual({
      kind: 'followUp',
      noteId: 'n5zs34j',
      words: WORDS,
      ask: ASK,
      answer: ANSWER,
    });
  });

  it('leaves an ordinary message alone', () => {
    expect(parseNoteFollowUp('why is the sidebar blank?')).toBeNull();
  });
});

describe('the n5zs34j follow-up on the Answers tab', () => {
  const note: BoardNote = {
    id: 'nfollow',
    ask: 'Context missing on follow-up',
    answer: 'Now shown.',
    messages: [{ id: 'bxtzx6n2fc5ttfa03xx1', text: TEXT, triaged: true }],
  };

  it('quotes its question and answer, then the follow-up, then "No attachments"', () => {
    boardReady.value = true;
    render(AnswersTab, {
      props: { snapshot: { ...EMPTY_BOARD, connected: true, notes: [note] }, send: () => {} },
    });
    const thread = screen.getByRole('region', {
      name: 'Follow-up to an answer you already got',
    });
    const text = thread.textContent ?? '';
    const order = [
      'Follow-up to an answer you already got',
      'Your earlier question',
      "I still see the 'No answer yet' error",
      'Claude’s answer',
      'Mostly wrong to have it.',
      'Your follow-up',
      WORDS,
      'No attachments',
    ].map(part => text.indexOf(part));
    expect(order.every(at => at >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    const quote = thread.querySelector('blockquote[aria-label="The earlier question and answer"]');
    expect(quote?.textContent).toContain('Mostly wrong to have it.');
    expect(quote?.textContent).not.toContain(WORDS);
    expect(text).not.toMatch(/n5zs34j|\bnote n\w{6}\b/);
  });

  it('links to the answer it replies to: the click opens that card on the Answers tab', async () => {
    resetFolderTabs();
    boardReady.value = true;
    const original: BoardNote = { id: 'n5zs34j', ask: ASK, answer: ANSWER };
    render(AnswersTab, {
      props: { snapshot: { ...EMPTY_BOARD, connected: true, notes: [original, note] }, send: () => {} },
    });
    const thread = screen.getByRole('region', { name: 'Follow-up to an answer you already got' });
    await fireEvent.click(within(thread).getByRole('button', { name: 'Open that answer' }));
    expect(activeTab.value).toBe('answers');
    await nextTick();
    await nextTick();
    const card = screen.getByRole('article', { name: `Claude’s answer to: ${ASK}` });
    expect(document.activeElement).toBe(card);
    expect(screen.queryByText(/already acknowledged/)).toBeNull();
  });

  it('says the linked answer is gone once it was acknowledged', async () => {
    resetFolderTabs();
    boardReady.value = true;
    render(AnswersTab, {
      props: { snapshot: { ...EMPTY_BOARD, connected: true, notes: [note] }, send: () => {} },
    });
    const thread = screen.getByRole('region', { name: 'Follow-up to an answer you already got' });
    await fireEvent.click(within(thread).getByRole('button', { name: 'Open that answer' }));
    expect(screen.getByText(/already acknowledged/)).toBeTruthy();
  });

  it('lists the files when the follow-up carried some', () => {
    boardReady.value = true;
    const withFile = {
      ...note,
      attachments: [{ id: 'att0001', name: 'banner.png', mime: 'image/png', size: 68 }],
    };
    render(AnswersTab, {
      props: { snapshot: { ...EMPTY_BOARD, connected: true, notes: [withFile] }, send: () => {} },
    });
    const files = screen.getByRole('list', { name: 'Attachments (1)' });
    expect(within(files).getByText('banner.png')).toBeTruthy();
    expect(screen.queryByText('No attachments')).toBeNull();
  });
});

describe('the task filed from that follow-up', () => {
  it('shows the note it replies to and its attachment state, unfolded', async () => {
    const task: BoardTask = {
      id: 'a512fh4z6cr04arhshi2',
      ask: 'Show note context for follow-ups',
      state: 'open',
      messages: [{ id: 'bxtzx6n2fc5ttfa03xx1', text: TEXT, triaged: true }],
    };
    render(TaskRow, { props: { task, focused: true, send: () => {} } });
    const heading = screen
      .getAllByRole('button')
      .find(b => b.hasAttribute('aria-expanded') && /message/i.test(b.textContent ?? ''));
    if (heading && heading.getAttribute('aria-expanded') === 'false') await fireEvent.click(heading);
    const thread = screen.getByRole('region', {
      name: 'Follow-up to an answer you already got',
    });
    expect(within(thread).getByText(WORDS)).toBeTruthy();
    expect(within(thread).getByText('No attachments')).toBeTruthy();
    expect(thread.textContent).not.toContain('n5zs34j');
    await fireEvent.click(within(thread).getByRole('button', { name: 'Open that answer' }));
    expect(activeTab.value).toBe('answers');
  });
});
