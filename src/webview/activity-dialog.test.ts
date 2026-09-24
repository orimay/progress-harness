import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ActivityEvent, WebviewIntentBody } from '../shared/protocol.ts';

/**
 * THE ACTIVITY LOG IS ON THE BOARD, AND A DOOR BESIDE IT REACHES THE PAST.
 *
 * USER, 2026-09-22: _"who needs this wall shown by default? a dialog may reveal with scroll loader
 * the log, now to past"_ — which built the door. USER, 2026-09-24: the log itself belongs "always
 * open on the board", so the door now leads only to what is OLDER than this window. Two promises,
 * and each is proven here against the thing that can break it:
 *
 *   1. ON THE BOARD — a SOURCE walk of `BoardTab.vue`, because the tab is a template this tree has
 *      no renderer for (see `vitest.config.ts`) and "is the feed painted" is a question about what
 *      the template contains.
 *   2. REACHING THE PAST — the real store, driven through the real bridge: what it asks the host
 *      for, what it does with a page that comes back, and when it stops asking. That is the half a
 *      source walk cannot decide, because a scroll handler that never sends anything looks exactly
 *      like one that does.
 */

const posted: (WebviewIntentBody & { id: string })[] = [];
vi.stubGlobal('acquireVsCodeApi', () => ({
  postMessage: (msg: WebviewIntentBody & { id: string }) => posted.push(msg),
}));

const {
  acceptActivityHistory,
  activityHistory,
  activityHistoryStatus,
  loadOlderActivity,
  mergeActivity,
  oldestStamp,
  openActivityHistory,
  resetActivityHistory,
} = await import('./activity-history.ts');

const webviewDir = import.meta.dirname;
const read = (...parts: string[]): string => readFileSync(resolve(webviewDir, ...parts), 'utf8');
const boardTab = read('components', 'BoardTab.vue');
const dialog = read('components', 'ActivityDialog.vue');
const app = read('App.vue');
const protocol = readFileSync(resolve(webviewDir, '..', 'shared', 'protocol.ts'), 'utf8');

const line = (at: string, text: string, id = text): ActivityEvent => ({
  id,
  at,
  kind: 'progress',
  taskId: 'aaa111',
  text,
});

const lastPosted = (): WebviewIntentBody & { id: string } => posted[posted.length - 1];

beforeEach(() => {
  posted.length = 0;
  resetActivityHistory();
});

describe('the feed is on the board, and the dialog is the door to the past', () => {
  /**
   * USER, 2026-09-24: the activity log belongs "always open on the board". The 2026-09-22 reading
   * of _"who needs this wall shown by default?"_ put it behind a dialog; that is reversed here, and
   * only the half the panel cannot do — walking back past this window into the tracker's work log —
   * stays behind the door.
   */
  it('paints the feed on the board, with nothing to press first', () => {
    expect(boardTab).toMatch(/<ActivityPanel :events="snapshot\.activity \?\? \[\]" \/>/);
  });

  it('still keeps the door to the older log, and it opens shut', () => {
    expect(boardTab).toMatch(/<ActivityDialog/);
    expect(boardTab).toContain('activityOpen = true');
    expect(boardTab).toContain('@close="activityOpen = false"');
    expect(boardTab).toContain('const activityOpen = ref(false)');
  });

  it('paints the same list in both, from the one component', () => {
    expect(dialog).toMatch(/<ActivityPanel/);
  });
});

describe('the dialog is a real dialog with a real scroll loader', () => {
  it('is a native <dialog> opened modally, so Esc and the focus trap are the platform’s', () => {
    expect(dialog).toMatch(/<dialog/);
    expect(dialog).toContain('showModal()');
    expect(dialog).toContain("@close=\"emit('close')\"");
  });

  it('loads on scroll, from the box that actually scrolls', () => {
    expect(dialog).toMatch(/overflow-y-auto/);
    expect(dialog).toContain('@scroll="onScroll"');
    expect(dialog).toContain('loadOlderActivity(oldestStamp(lines.value))');
  });

  it('also loads when the list is too short to scroll at all', () => {
    // Nothing fires a scroll event in a box whose content fits, so a first page of four lines
    // would otherwise be the end of the log with no way to ask for more.
    expect(dialog).toContain('fillViewport');
    expect(dialog).toContain('box.scrollHeight > box.clientHeight');
  });

  it('reads NOTHING while it is shut', () => {
    // MEASURED IN CHROMIUM, 2026-09-22: a closed `<dialog>` is `display: none`, so its scroller
    // reports `scrollHeight === clientHeight === 0` and the "too short to scroll, load more" guard
    // answered yes for a list of any length — the board pulled the whole history at boot with
    // nobody having opened anything. Three guards, each pinned here.
    expect(dialog).toContain('if (!props.open) return');
    expect(dialog).toContain('box.clientHeight === 0');
    expect(dialog).toMatch(/v-if="open"/);
  });

  it('says which of the three things it is doing, in the reader’s own words', () => {
    expect(dialog).toContain('Loading earlier activity');
    expect(dialog).toContain('That is the whole log.');
    expect(dialog).toContain('Could not read earlier activity');
  });
});

describe('the past travels as its own frame, never on the snapshot', () => {
  it('carries an intent for one page and a frame that answers it', () => {
    expect(protocol).toContain(
      "{ type: 'loadActivityHistory'; before?: string; limit?: number }",
    );
    expect(protocol).toContain(
      "{ type: 'activityHistory'; before?: string; events: ActivityEvent[]; more: boolean }",
    );
  });

  it('is routed into the store by the shell, like an attachment’s bytes', () => {
    expect(app).toContain('acceptActivityHistory(ev.data)');
  });
});

describe('what the store asks for, and when it stops asking', () => {
  it('asks for the newest page with no cursor when the dialog opens', () => {
    openActivityHistory();
    expect(lastPosted().type).toBe('loadActivityHistory');
    // `plain()` drops undefined keys on the way across, so "no cursor" is the ABSENT key — which
    // is exactly what the host reads as "rebuild and give me the newest page".
    expect('before' in lastPosted()).toBe(false);
    expect(activityHistoryStatus.value).toBe('loading');
  });

  it('asks for the page BELOW the oldest line on screen when the reader scrolls', () => {
    openActivityHistory();
    acceptActivityHistory({
      type: 'activityHistory',
      events: [line('2026-09-16T08:00:00.000Z', 'newer'), line('2026-09-14T08:00:00.000Z', 'older')],
      more: true,
    });
    expect(activityHistoryStatus.value).toBe('idle');

    loadOlderActivity(oldestStamp(activityHistory.value));
    expect(lastPosted()).toMatchObject({
      type: 'loadActivityHistory',
      before: '2026-09-14T08:00:00.000Z',
    });
  });

  it('sends nothing more once the host says the log has ended', () => {
    openActivityHistory();
    acceptActivityHistory({
      type: 'activityHistory',
      events: [line('2026-09-16T08:00:00.000Z', 'only')],
      more: false,
    });
    expect(activityHistoryStatus.value).toBe('reachedEnd');

    const before = posted.length;
    loadOlderActivity('2026-09-16T08:00:00.000Z');
    loadOlderActivity('2026-09-16T08:00:00.000Z');
    // A flick of the wheel fires scroll many times; a loader that asked each time would hammer the
    // tracker for a page that does not exist.
    expect(posted).toHaveLength(before);
  });

  it('sends nothing while a page is already in flight', () => {
    openActivityHistory();
    const before = posted.length;
    loadOlderActivity('2026-09-16T08:00:00.000Z');
    expect(posted).toHaveLength(before);
  });

  it('keeps the pages it has already read as the reader walks further back', () => {
    openActivityHistory();
    acceptActivityHistory({
      type: 'activityHistory',
      events: [line('2026-09-16T08:00:00.000Z', 'first page')],
      more: true,
    });
    acceptActivityHistory({
      type: 'activityHistory',
      events: [line('2026-09-10T08:00:00.000Z', 'second page')],
      more: false,
    });
    expect(activityHistory.value.map(e => e.text)).toEqual(['first page', 'second page']);
  });

  it('starts over when the dialog is opened again, rather than resuming a stale walk', () => {
    openActivityHistory();
    acceptActivityHistory({
      type: 'activityHistory',
      events: [line('2026-09-16T08:00:00.000Z', 'from the last time it was open')],
      more: false,
    });
    openActivityHistory();
    expect(activityHistory.value).toEqual([]);
    expect('before' in lastPosted()).toBe(false);
  });
});

describe('this window’s feed and the tracker’s history read as one list', () => {
  const session = [line('2026-09-22T09:00:00.000Z', 'this window')];

  it('puts the past under the present, newest first', () => {
    const past = [
      line('2026-09-20T09:00:00.000Z', 'last week'),
      line('2026-09-21T09:00:00.000Z', 'yesterday'),
    ];
    expect(mergeActivity(session, past).map(e => e.text)).toEqual([
      'this window',
      'yesterday',
      'last week',
    ]);
  });

  it('paints a line the two halves both hold exactly once', () => {
    // Both read the SAME `work_log`, so a line written a minute ago is in both. Painting it twice
    // is the one thing a reader would read as the harness having done the work twice.
    const past = [line('2026-09-22T09:00:00.000Z', 'this window', 'h-from-the-tracker')];
    expect(mergeActivity(session, past)).toHaveLength(1);
  });

  it('names the oldest line on screen, whichever half it came from', () => {
    const past = [line('2026-09-01T09:00:00.000Z', 'ancient')];
    expect(oldestStamp(mergeActivity(session, past))).toBe('2026-09-01T09:00:00.000Z');
  });
});
