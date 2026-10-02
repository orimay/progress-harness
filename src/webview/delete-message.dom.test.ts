// @vitest-environment happy-dom
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { cleanup, fireEvent, render, screen } from '@testing-library/vue';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { BoardInboxMessage } from '../shared/protocol.ts';

// The card links task references through the board store, which reaches for the VS Code API.
vi.stubGlobal('acquireVsCodeApi', () => ({ postMessage: () => undefined }));
const { default: InboxMessageCard } = await import('./components/InboxMessageCard.vue');
const { controlKey, controlKeyFor } = await import('./in-flight');
const { optimisticFor } = await import('./optimistic');

/**
 * DELETE AN UNTRIAGED MESSAGE from the board (msg:dlj1msifnevrhvuipybh). One press is one intent;
 * the host asks modally, and only a confirm sends the `inbox` page's `"confirm":true`.
 */
const host = readFileSync(resolve(import.meta.dirname, '../extension/index.ts'), 'utf8');
const tab = readFileSync(resolve(import.meta.dirname, './components/TasksTab.vue'), 'utf8');

const message = (over: Partial<BoardInboxMessage> = {}): BoardInboxMessage =>
  ({ id: 'm1', text: 'please delete me', author: 'user', state: 'waiting', ...over }) as BoardInboxMessage;

afterEach(cleanup);

describe('the delete control on an inbox message', () => {
  it('emits the message id when pressed', async () => {
    const view = render(InboxMessageCard, { props: { message: message() } });
    await fireEvent.click(screen.getByRole('button', { name: 'Delete…' }));
    expect(view.emitted('delete')).toEqual([['m1']]);
  });

  it('is offered on a held message too', () => {
    render(InboxMessageCard, { props: { message: message({ state: 'held' }) } });
    expect(screen.getByRole('button', { name: 'Delete…' })).toBeTruthy();
  });

  it('is offered while a triage run is reading the message — the page takes it off that run', () => {
    render(InboxMessageCard, { props: { message: message({ state: 'triaging' }) } });
    expect(screen.getByRole('button', { name: 'Delete…' })).toBeTruthy();
  });

  it('is wired to the deleteMessage intent by the Tasks tab', () => {
    expect(tab).toContain("props.send({ type: 'deleteMessage', messageId })");
    expect(tab).toContain('@delete="onDeleteMessage"');
  });
});

describe('the host', () => {
  it('asks modally, and only a confirm runs the inbox page', () => {
    const fn = host.indexOf('async function deleteMessage(');
    const ask = host.indexOf('showWarningMessage(', fn);
    const guard = host.indexOf('if (picked !== confirmLabel) return;', fn);
    const write = host.indexOf('await runInboxIntent(intent);', fn);
    expect(fn).toBeGreaterThan(-1);
    expect(ask).toBeGreaterThan(fn);
    expect(guard).toBeGreaterThan(ask);
    expect(write).toBeGreaterThan(guard);
    expect(host).toContain("case 'deleteMessage':\n      return deleteMessage(msg).then(queueSnapshotPush);");
  });
});

describe('busy state', () => {
  it('keys the press on its message, and paints nothing optimistically', () => {
    expect(controlKeyFor({ type: 'deleteMessage', messageId: 'm1' })).toBe(controlKey('deleteMessage', 'm1'));
    expect(optimisticFor({ type: 'deleteMessage', messageId: 'm1' })).toBeUndefined();
  });
});
