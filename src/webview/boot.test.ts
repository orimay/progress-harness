import { readFileSync } from 'fs';
import { join } from 'path';
import { describe, expect, it } from 'vitest';
import { EMPTY_BOARD, UNREAD_COUNTS } from '../shared/empty-board.ts';
import { boardReady, NOT_READ_TITLE, readyTitle } from './boot.ts';

const read = (rel: string) => readFileSync(join(__dirname, rel), 'utf8');

describe('the board before it has read anything', () => {
  it('claims nothing it does not know', () => {
    // Every TRACKER number unknown — `0` is a claim, and the Flow stops print `—` for null.
    // `doneSession` is the exception and says so where it is defined: it counts worker
    // returns in this window, not rows, and none have happened. `fulfilledSession` likewise.
    const { doneSession, fulfilledSession, ...fromTheTracker } = UNREAD_COUNTS;
    expect(Object.values(fromTheTracker).every(v => v === null)).toBe(true);
    expect(doneSession).toBe(0);
    expect(fulfilledSession).toBe(0);
    expect(EMPTY_BOARD.connected).toBe(false);
    expect(EMPTY_BOARD.tasks).toEqual([]);
  });

  it('opens stopped, so no window paints a Pause button for a lane that is not running', () => {
    expect(EMPTY_BOARD.lane.paused).toBe(true);
    expect(EMPTY_BOARD.lane.finishing).toBe(false);
    expect([EMPTY_BOARD.lane.task, EMPTY_BOARD.lane.triage, EMPTY_BOARD.lane.validate]).toEqual([
      'paused',
      'paused',
      'paused',
    ]);
  });

  it('is what App.vue paints before the first snapshot, and it flips the ready flag on one', () => {
    const app = read('App.vue');
    // The paint comes from the store now (server snapshot + in-flight optimistic ops); what it
    // starts from is still this one honest constant.
    expect(app).toContain("import { applyFrame, board, folderSnapshot, send } from './board-store';");
    expect(read('board-store.ts')).toContain('shallowRef<BoardSnapshot>(EMPTY_BOARD)');
    expect(app).toContain('boardReady.value = true;');
    // The webview must not call a normal cold open "stalled" (`shared/boot-budget.ts`).
    expect(app).toContain('WEBVIEW_BOOT_STALL_MS');
  });

  it('starts not-ready and says why', () => {
    expect(boardReady.value).toBe(false);
    expect(readyTitle('own sentence')).toBe(NOT_READ_TITLE);
    boardReady.value = true;
    expect(readyTitle('own sentence')).toBe('own sentence');
    boardReady.value = false;
  });
});

describe('nothing that writes is reachable before the first snapshot', () => {
  it('holds the lane controls', () => {
    const panel = read('components/RightNowPanel.vue');
    // Continue / Pause / Stop, the per-lane "Look again" that unlatches a held lane, and the task
    // lane count — all five
    // gated on the same flag. Each one also disables itself while its own write is unanswered
    // (`in-flight.ts`), so the flag is read out of a wider expression now; what this guards is
    // that none of them lost it.
    expect(panel.match(/:disabled="[^"]*!boardReady[^"]*"/g)?.length).toBe(5);
    expect(panel).toContain(':disabled="props.lane.stopping || !boardReady || stopBusy"');
  });

  it('holds the capture box and the reorder arrows', () => {
    const tasks = read('components/TasksTab.vue');
    // The text box, the Capture button, and the Attach picker. The third writes nothing by itself,
    // but a file attached to a capture that cannot be filed is a dead end — the picker is held on
    // the same flag as the button it feeds.
    expect(tasks.match(/:disabled="[^"]*!boardReady[^"]*"/g)?.length).toBe(3);
    expect(tasks).toContain('boardReady.value && !!moveNeighbour(');
  });

  it('leaves the folder tabs alone — switching folder is the fix for a board that cannot read', () => {
    expect(read('components/FolderTabStrip.vue')).not.toContain('boardReady');
  });

  it('says "not read yet" rather than "none" on the two lists that were empty either way', () => {
    for (const tab of ['components/TasksTab.vue', 'components/QuestionsTab.vue']) {
      const src = read(tab);
      expect(src).toContain('v-if="!boardReady"');
      expect(src).toContain('v-else-if=');
    }
  });
});

describe('the first paint does not wait on the tracker', () => {
  const host = read('../extension/index.ts');

  it('sends a settings-only frame before the tracker read is awaited', () => {
    const gate = host.indexOf('if (!s.lastSnapshot) {');
    const pending = host.indexOf('postBoard(sender, trackerPendingSnapshot());', gate);
    const read = host.indexOf('await boundedPush();', gate);
    expect(gate).toBeGreaterThan(-1);
    expect(pending).toBeGreaterThan(gate);
    expect(read).toBeGreaterThan(pending);
  });

  it('paints the boot read itself through the pump, and a failed board to both views on timeout', () => {
    const start = host.indexOf('async function boundedPush(');
    const body = host.slice(start, host.indexOf('\n}\n', start));
    expect(body).toContain('Promise.race([queueSnapshotPush(), timeout])');
    expect(body).not.toContain('buildSnapshot(');
    expect(body).toContain('postBoard(panel?.webview, shown);');
    expect(body).toContain('postBoard(boardView?.webview, shown);');
  });

  it('builds that frame with no tracker read at all', () => {
    const start = host.indexOf('function trackerPendingSnapshot(');
    const body = host.slice(start, host.indexOf('\n}\n', start));
    expect(body).toContain('trackerPending: true');
    expect(body).toContain('dev: config.dev');
    expect(body).not.toMatch(/await|getBoardData|connect\(|connectToRoot/);
  });

  it('paints settings on that frame and keeps every tracker part loading', () => {
    const app = read('App.vue');
    const settings = app.indexOf('settingsReady.value = true;');
    const gate = app.indexOf('if (board.value.trackerPending) {');
    const board = app.indexOf('boardReady.value = true;');
    expect(settings).toBeGreaterThan(-1);
    expect(gate).toBeGreaterThan(settings);
    expect(board).toBeGreaterThan(gate);
    for (const part of ['components/AccountGroups.vue', 'components/RoleBindings.vue']) {
      const src = read(part);
      expect(src).toContain('v-if="!settingsReady"');
      expect(src).not.toContain('boardReady');
    }
  });
});
