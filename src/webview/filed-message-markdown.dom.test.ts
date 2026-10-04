// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/vue';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { BoardInboxMessage } from '../shared/protocol.ts';
import { EMPTY_BOARD } from '../shared/empty-board.ts';

const posted: { type: string; id: string }[] = [];
vi.stubGlobal('acquireVsCodeApi', () => ({
  postMessage: (msg: { type: string; id: string }) => posted.push(msg),
}));

const { boardReady } = await import('./boot');
const { acceptHostMessage } = await import('./bridge');
const { resetInFlight } = await import('./in-flight');
const { default: InboxMessageCard } = await import('./components/InboxMessageCard.vue');
const { default: TasksTab } = await import('./components/TasksTab.vue');

/**
 * FILED WORDS READ AS MARKDOWN while they wait for triage (msg:k1y6lhvelbhftkcwdigx): "things that
 * I file (You Waiting for triage) in tasks don't show with markdown formatting". The card and the
 * just-captured echo both render the words; the card stays editable behind its Edit button.
 */
const WORDS = 'Fix **the login** bug\n\n- run `npm test`';

const message = (over: Partial<BoardInboxMessage> = {}): BoardInboxMessage =>
  ({ id: 'm1', text: WORDS, author: 'user', state: 'waiting', ...over }) as BoardInboxMessage;

const card = () => screen.getByRole('article');
const box = () => screen.getByRole<HTMLTextAreaElement>('textbox', { name: /^Message/ });

const expectFormatted = (el: Element) => {
  expect(el.querySelector('strong')?.textContent).toBe('the login');
  expect(el.querySelector('li')).toBeTruthy();
  expect(el.querySelector('code')?.textContent).toBe('npm test');
  expect(el.textContent).not.toContain('**');
  expect(el.textContent).not.toContain('`');
  expect(el.textContent).not.toContain('- run');
};

afterEach(() => {
  cleanup();
  boardReady.value = false;
  resetInFlight();
  posted.length = 0;
});

describe('a message waiting for triage', () => {
  it.each(['waiting', 'held', 'triaging'] as const)('renders its markdown when %s', state => {
    render(InboxMessageCard, { props: { message: message({ state }) } });
    expectFormatted(card());
  });

  it('opens the words for editing, and Save sends the changed words', async () => {
    const view = render(InboxMessageCard, { props: { message: message() } });
    await fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
    expect(box().value).toBe(WORDS);
    await fireEvent.update(box(), 'Fix the logout bug');
    await fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(view.emitted('edit')).toEqual([['m1', 'Fix the logout bug', false]]);
  });

  it('cancels an Edit with nothing changed back to the rendered words', async () => {
    // msg:tai1yw3oo813vsq4gtzb: "when I press edit and do no changes, I can't cancel edit".
    const view = render(InboxMessageCard, { props: { message: message() } });
    await fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
    expect(box().value).toBe(WORDS);
    await fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('textbox')).toBeNull();
    expectFormatted(card());
    expect(screen.getByRole('button', { name: 'Edit' })).toBeTruthy();
    expect(view.emitted('edit')).toBeUndefined();
  });

  it('cancels a changed draft back to the saved words', async () => {
    const view = render(InboxMessageCard, { props: { message: message() } });
    await fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
    await fireEvent.update(box(), 'half typed');
    await fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('textbox')).toBeNull();
    expectFormatted(card());
    expect(view.emitted('edit')).toBeUndefined();
  });

  it('saves a held message and sends it back', async () => {
    const view = render(InboxMessageCard, { props: { message: message({ state: 'held' }) } });
    await fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
    await fireEvent.update(box(), 'Fix the logout bug');
    await fireEvent.click(screen.getByRole('button', { name: 'Save and send back' }));
    expect(view.emitted('edit')).toEqual([['m1', 'Fix the logout bug', true]]);
  });

  it('keeps an unsaved draft savable when triage claims the row, and Take over fires', async () => {
    const view = render(InboxMessageCard, { props: { message: message() } });
    await fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
    await fireEvent.update(box(), 'half typed');
    await view.rerender({ message: message({ state: 'triaging' }) });
    expect(box().value).toBe('half typed');
    expect(box().readOnly).toBe(false);
    await fireEvent.click(screen.getByRole('button', { name: 'Take over' }));
    expect(view.emitted('takeOver')).toEqual([['m1']]);
    await fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(view.emitted('edit')).toEqual([['m1', 'half typed', false]]);
  });

  it('deletes a message being triaged in one click, without taking it over first', async () => {
    // "Take it over first" was a step the tracker can take itself (2026-10-02).
    const view = render(InboxMessageCard, { props: { message: message({ state: 'triaging' }) } });
    await fireEvent.click(screen.getByRole('button', { name: 'Delete…' }));
    expect(view.emitted('delete')).toEqual([['m1']]);
    expect(view.emitted('takeOver')).toBeUndefined();
  });

  it('fires Send back unchanged, Move to folder… and Delete…', async () => {
    const view = render(InboxMessageCard, { props: { message: message({ state: 'held' }) } });
    await fireEvent.click(screen.getByRole('button', { name: 'Send back unchanged' }));
    await fireEvent.click(screen.getByRole('button', { name: 'Move to folder…' }));
    await fireEvent.click(screen.getByRole('button', { name: 'Delete…' }));
    expect(view.emitted('release')).toEqual([['m1']]);
    expect(view.emitted('move')).toEqual([['m1']]);
    expect(view.emitted('delete')).toEqual([['m1']]);
  });
});

describe('the just-captured line on the Tasks tab', () => {
  it('renders the filed words as markdown', async () => {
    boardReady.value = true;
    render(TasksTab, { props: { snapshot: EMPTY_BOARD, send: () => undefined } });
    await fireEvent.update(screen.getByRole('textbox', { name: /^New task/ }), WORDS);
    await fireEvent.click(screen.getByRole('button', { name: /^Capture/ }));
    const id = posted.filter(m => m.type === 'createTask').at(-1)!.id;
    acceptHostMessage({ type: 'intentSettled', id } as never);
    const line = await waitFor(() => screen.getByText(/Captured — waiting for triage/));
    expectFormatted(line);
  });
});
