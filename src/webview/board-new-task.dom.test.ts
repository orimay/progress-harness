// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen } from '@testing-library/vue';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EMPTY_BOARD } from '../shared/empty-board.ts';
import type { WebviewIntent } from '../shared/protocol.ts';

vi.stubGlobal('acquireVsCodeApi', () => ({ postMessage: () => undefined }));
const { default: BoardTab } = await import('./components/BoardTab.vue');

/** NEW TASK FROM THE BOARD (msg:6q0957kizg9nlu8pzit7): the board files a task without leaving it. */
let sent: WebviewIntent[] = [];
beforeEach(() => {
  sent = [];
  render(BoardTab, { props: { snapshot: EMPTY_BOARD, send: (i: WebviewIntent) => sent.push(i) } });
});
afterEach(cleanup);

const open = () => fireEvent.click(screen.getByRole('button', { name: /^New task/ }));
const ask = () => screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'What needs doing' });
const done = () => screen.getByRole<HTMLTextAreaElement>('textbox', { name: /Done when/ });
const submit = () => fireEvent.click(screen.getByRole('button', { name: 'Create task' }));

describe('board new-task control', () => {
  it('files createTask with ask and done-when, then closes the form', async () => {
    await open();
    await fireEvent.update(ask(), '  Fix the footer  ');
    await fireEvent.update(done(), 'footer shows version');
    await submit();
    expect(sent).toEqual([{ type: 'createTask', ask: 'Fix the footer', verify: 'footer shows version' }]);
    expect(screen.queryByRole('textbox', { name: 'What needs doing' })).toBeNull();
  });

  it('omits an empty done-when', async () => {
    await open();
    await fireEvent.update(ask(), 'Only words');
    await submit();
    expect(sent).toEqual([{ type: 'createTask', ask: 'Only words' }]);
  });

  it('sends nothing for a blank ask', async () => {
    await open();
    await fireEvent.update(ask(), '   ');
    await submit();
    expect(sent).toEqual([]);
    expect(ask()).toBeTruthy();
  });

  it('Cancel closes without sending', async () => {
    await open();
    await fireEvent.update(ask(), 'x');
    await fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(sent).toEqual([]);
    expect(screen.queryByRole('textbox', { name: 'What needs doing' })).toBeNull();
  });
});

describe('board new-task Cmd+Enter (msg:ttcrvqpjxcoc6t8cirvr)', () => {
  it('Cmd+Enter in the ask files the task like Create task', async () => {
    await open();
    await fireEvent.update(ask(), 'Fix it');
    await fireEvent.keyDown(ask(), { key: 'Enter', metaKey: true });
    expect(sent).toEqual([{ type: 'createTask', ask: 'Fix it' }]);
    expect(screen.queryByRole('textbox', { name: 'What needs doing' })).toBeNull();
  });

  it('Cmd+Enter in done-when also files', async () => {
    await open();
    await fireEvent.update(ask(), 'A');
    await fireEvent.update(done(), 'B');
    await fireEvent.keyDown(done(), { key: 'Enter', metaKey: true });
    expect(sent).toEqual([{ type: 'createTask', ask: 'A', verify: 'B' }]);
  });

  it('plain Enter does not file; Cmd+Enter on blank ask sends nothing', async () => {
    await open();
    await fireEvent.update(ask(), 'A');
    await fireEvent.keyDown(ask(), { key: 'Enter' });
    expect(sent).toEqual([]);
    await fireEvent.update(ask(), '  ');
    await fireEvent.keyDown(ask(), { key: 'Enter', metaKey: true });
    expect(sent).toEqual([]);
  });
});
