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
const { acceptMedia, resetMedia } = await import('./attachment-media');

/**
 * MOVE A TASK OR A MESSAGE TO ANOTHER FOLDER, from the board (user request
 * msg:spocxbahl1o33usv8r9y: "if I move a task, the message that caused it travels too"). One press
 * is one intent; the host picks the folder, shows what moves, and runs the `move-folder` page,
 * which carries the linked rows itself.
 */
const row = readFileSync(resolve(import.meta.dirname, './components/TaskRow.vue'), 'utf8');
const host = readFileSync(resolve(import.meta.dirname, '../extension/index.ts'), 'utf8');

const message = (over: Partial<BoardInboxMessage> = {}): BoardInboxMessage =>
  ({ id: 'm1', text: 'please move me', author: 'user', state: 'waiting', ...over }) as BoardInboxMessage;

afterEach(cleanup);

describe('the move control on an inbox message', () => {
  it('emits the message id when pressed', async () => {
    const view = render(InboxMessageCard, { props: { message: message() } });
    await fireEvent.click(screen.getByRole('button', { name: 'Move to folder…' }));
    expect(view.emitted('move')).toEqual([['m1']]);
  });

  it('is offered while a triage run is reading the message — the move takes it off that run', async () => {
    const view = render(InboxMessageCard, { props: { message: message({ state: 'triaging' }) } });
    await fireEvent.click(screen.getByRole('button', { name: 'Move to folder…' }));
    expect(view.emitted('move')).toEqual([['m1']]);
  });
});

describe('the files on an inbox message', () => {
  it('shows each attachment, and the image once its bytes arrive', async () => {
    resetMedia();
    render(InboxMessageCard, {
      props: {
        message: message({
          attachments: [{ id: 'att1', name: 'shot.png', mime: 'image/png', size: 2048 }],
        }),
      },
    });
    expect(screen.getByRole('list', { name: 'Attachments (1)' }).textContent).toContain('shot.png');
    expect(screen.getByText('loading the image…')).toBeTruthy();

    acceptMedia({ type: 'attachment', id: 'att1', mime: 'image/png', data: 'AAAB' });
    const open = await screen.findByRole('button', { name: 'Open shot.png at full size' });
    expect(open.querySelector('img')?.getAttribute('src')).toBe('data:image/png;base64,AAAB');
  });

  it('paints no file list for a message without attachments', () => {
    render(InboxMessageCard, { props: { message: message() } });
    expect(screen.queryByRole('list', { name: /Attachments/ })).toBeNull();
  });
});

describe('the move control on a task card', () => {
  it('sends the task id, and is offered on a task a worker holds', () => {
    expect(row).toContain("props.send({ type: 'moveTaskToFolder', taskId: props.task.id })");
    expect(row).toContain(':disabled="folderMoveBusy"');
    expect(row).not.toContain('Stop its worker first, then move it.');
  });
});

describe('the host', () => {
  it('previews with the move-folder page, asks, and only then moves with confirm', () => {
    const preview = host.indexOf("const payload = { page: 'move-folder', ...subject, folder };");
    const ask = host.indexOf('Move to “${folderName(folder)}”?');
    const write = host.indexOf('JSON.stringify({ ...payload, confirm: true })');
    expect(preview).toBeGreaterThan(-1);
    expect(ask).toBeGreaterThan(preview);
    expect(write).toBeGreaterThan(ask);
    expect(host).toContain('if (answer !== confirmLabel) return;');
  });

  it("moves as the user, and stops the triage worker on each moved message", () => {
    const body = host.slice(host.indexOf('async function moveToFolder('), host.indexOf('function taskLabel('));
    expect(body.match(/caller: 'user'/g)).toHaveLength(2);
    expect(body).toContain("stopWorkersFor(`message:${messageId}`, 'triage')");
  });

  it('routes both intents to it', () => {
    expect(host).toContain("return moveToFolder({ task: msg.taskId }).then(queueSnapshotPush);");
    expect(host).toContain("return moveToFolder({ message: msg.messageId }).then(queueSnapshotPush);");
  });
});

describe('busy state', () => {
  it('keys each press on its own task or message, and paints nothing optimistically', () => {
    expect(controlKeyFor({ type: 'moveTaskToFolder', taskId: 't1' })).toBe(
      controlKey('moveTaskToFolder', 't1'),
    );
    expect(controlKeyFor({ type: 'moveMessageToFolder', messageId: 'm1' })).toBe(
      controlKey('moveMessageToFolder', 'm1'),
    );
    expect(optimisticFor({ type: 'moveTaskToFolder', taskId: 't1' })).toBeUndefined();
  });
});
