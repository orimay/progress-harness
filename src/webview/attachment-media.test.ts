import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { WebviewIntentBody } from '../shared/protocol.ts';

/**
 * The fetch-once table behind every inline preview. It pulls in `bridge.ts`, which talks to the
 * webview host at module load, so the fake below IS the host for this file: it records what was
 * asked for and answers in the test's own time.
 *
 * What is pinned here is the part a browser run cannot show: that a file is asked for ONCE however
 * many cards render it, and that a refusal is remembered as a refusal instead of becoming a
 * request per repaint.
 */
const posted: (WebviewIntentBody & { id: string })[] = [];
vi.stubGlobal('acquireVsCodeApi', () => ({
  postMessage: (msg: WebviewIntentBody & { id: string }) => posted.push(msg),
}));

const { acceptHostMessage } = await import('./bridge.ts');
const { acceptMedia, dataUrl, mediaState, previewKind, requestMedia, resetMedia } = await import(
  './attachment-media.ts'
);

const loads = () => posted.filter(m => m.type === 'loadAttachment');

beforeEach(() => {
  posted.length = 0;
  resetMedia();
});

describe('what can be shown inline', () => {
  it('paints images and videos, whatever the subtype', () => {
    expect(previewKind('image/png')).toBe('image');
    expect(previewKind('image/svg+xml')).toBe('image');
    expect(previewKind('VIDEO/MP4')).toBe('video');
    expect(previewKind('video/quicktime')).toBe('video');
  });

  it('paints nothing for anything else, so the chip stands alone', () => {
    expect(previewKind('application/pdf')).toBeNull();
    expect(previewKind('text/plain')).toBeNull();
    expect(previewKind('')).toBeNull();
  });

  it('builds the src out of the two fields the frame carries', () => {
    expect(dataUrl('image/png', 'AAAB')).toBe('data:image/png;base64,AAAB');
  });
});

describe('one file is fetched once', () => {
  it('asks the host, and says so while waiting', () => {
    requestMedia('q1x8wd2m');
    expect(loads()).toHaveLength(1);
    expect(loads()[0]).toMatchObject({ type: 'loadAttachment', attachmentId: 'q1x8wd2m' });
    expect(mediaState('q1x8wd2m')).toEqual({ status: 'loading' });
  });

  it('does not ask twice for the same file', () => {
    // The same file can be on screen in the panel and the sidebar at once, and a card re-renders
    // on every board frame; each of those must not pull megabytes through the port again.
    requestMedia('q1x8wd2m');
    requestMedia('q1x8wd2m');
    acceptMedia({ type: 'attachment', id: 'q1x8wd2m', mime: 'image/png', data: 'AAAB' });
    requestMedia('q1x8wd2m');
    expect(loads()).toHaveLength(1);
  });

  it('holds the bytes as the src an <img> takes once they land', () => {
    requestMedia('q1x8wd2m');
    acceptMedia({ type: 'attachment', id: 'q1x8wd2m', mime: 'image/png', data: 'AAAB' });
    expect(mediaState('q1x8wd2m')).toEqual({
      status: 'ready',
      src: 'data:image/png;base64,AAAB',
    });
  });

  it('keeps a frame for a file nobody asked for — a later card finds it already there', () => {
    acceptMedia({ type: 'attachment', id: '4zpk60s1', mime: 'video/mp4', data: 'BBBC' });
    requestMedia('4zpk60s1');
    expect(loads()).toHaveLength(0);
    expect(mediaState('4zpk60s1')).toMatchObject({ status: 'ready' });
  });

  it('ignores every other frame', () => {
    expect(acceptMedia({ type: 'error', message: 'nope' })).toBe(false);
  });
});

describe('a file that cannot be read', () => {
  it('remembers the host’s own words, and stops asking', async () => {
    requestMedia('gone1234');
    const asked = loads()[0];
    acceptHostMessage({
      type: 'intentFailed',
      id: asked.id,
      message: 'no attachment att:gone1234 in this tracker',
    });
    // The rejection settles on a microtask; the state is written in its handler.
    await Promise.resolve();
    await Promise.resolve();
    expect(mediaState('gone1234')).toEqual({
      status: 'failed',
      message: 'no attachment att:gone1234 in this tracker',
    });
    requestMedia('gone1234');
    expect(loads()).toHaveLength(1);
  });
});
