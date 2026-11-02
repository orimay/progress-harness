// @vitest-environment happy-dom
import { cleanup, render, screen, within } from '@testing-library/vue';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { nextTick } from 'vue';
import type { BoardSnapshot } from '../shared/protocol.ts';
import { EMPTY_BOARD } from '../shared/empty-board.ts';

const posted: unknown[] = [];
vi.stubGlobal('acquireVsCodeApi', () => ({ postMessage: (m: unknown) => posted.push(m) }));

const { boardReady } = await import('./boot');
const { acceptMedia, resetMedia } = await import('./attachment-media');
const { default: QuestionsTab } = await import('./components/QuestionsTab.vue');

/** USER, 2026-11-02: a question listing screenshot paths "must be fixed" — they want to compare the images. */

const ask = 'Which looks right?\n- `~/shots/a.png`\n- /tmp/shots/b one.jpg is not a path\n- /tmp/shots/b.jpg\n- ~/notes.txt';
const snapshot: BoardSnapshot = {
  ...EMPTY_BOARD,
  connected: true,
  root: '/work/a',
  questions: [{ id: 'qimg', taskId: 'taskimg00001', ask, askedAt: '2026-11-02T01:00:00.000Z' }],
};

afterEach(() => {
  cleanup();
  resetMedia();
  posted.length = 0;
  boardReady.value = false;
});

describe('a question whose text names local image files shows them inline', () => {
  it('asks the host for each image path once, and paints what comes back', async () => {
    boardReady.value = true;
    render(QuestionsTab, { props: { snapshot, send: () => {} } });
    const card = within(screen.getByRole('article', { name: `Question: ${ask}` }));
    const ids = posted.map(m => (m as { attachmentId?: string }).attachmentId).filter(Boolean);
    expect(ids).toEqual(['file:~/shots/a.png', 'file:/tmp/shots/b.jpg']);
    acceptMedia({ type: 'attachment', id: 'file:~/shots/a.png', mime: 'image/png', data: 'AAAA' });
    await nextTick();
    const img = card.getByRole('img', { name: '~/shots/a.png' }) as HTMLImageElement;
    expect(img.src).toBe('data:image/png;base64,AAAA');
    // USER 2026-11-02: path as a caption BELOW the image.
    const figure = img.closest('figure')!;
    expect(figure.querySelector('figcaption')?.textContent).toBe('~/shots/a.png');
    expect(img.compareDocumentPosition(figure.querySelector('figcaption')!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    // The answer box stays on the same card.
    expect(card.getByRole('textbox')).toBeTruthy();
  });

  it('a question with no image path asks for nothing', () => {
    boardReady.value = true;
    render(QuestionsTab, {
      props: { snapshot: { ...snapshot, questions: [{ ...snapshot.questions[0], ask: 'Red or blue? see ~/a.txt' }] }, send: () => {} },
    });
    expect(posted.filter(m => (m as { type?: string }).type === 'loadAttachment')).toEqual([]);
  });
});

describe('a click on an inline image opens it in the editor', () => {
  it('a question image asks the host to open its path', async () => {
    boardReady.value = true;
    render(QuestionsTab, { props: { snapshot, send: () => {} } });
    acceptMedia({ type: 'attachment', id: 'file:~/shots/a.png', mime: 'image/png', data: 'AAAA' });
    await nextTick();
    screen.getByRole('button', { name: 'Open ~/shots/a.png in the editor' }).click();
    expect(posted).toContainEqual(expect.objectContaining({ type: 'openInEditor', path: '~/shots/a.png' }));
  });
  it('openInEditor hands over the bytes on screen', async () => {
    const { openInEditor } = await import('./open-in-editor');
    openInEditor({ name: 'v.mp4', src: 'data:video/mp4;base64,AQID' });
    expect(posted).toContainEqual(expect.objectContaining({ type: 'openInEditor', name: 'v.mp4', src: 'data:video/mp4;base64,AQID' }));
  });
});
