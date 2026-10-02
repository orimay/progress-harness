import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { NotificationSettings } from '../shared/protocol.ts';
import {
  noticesFor,
  notificationFacts,
  type NotificationSource,
  otherFolderNotice,
} from './notifications.ts';

/**
 * USER, 2026-10-01 (msg:kakduen7zrkgk8pc7u4k): "instead of showing notification from another folder
 * when i switch there, notify me when it happens, just say it was in another folder and make
 * notification open that".
 */
const ALL_ON: NotificationSettings = {
  allTasksDone: true,
  responses: true,
  questions: true,
};

const read = (questionIds: string[]): NotificationSource => ({
  root: '/work/api',
  counts: { open: 2, active: 1, validating: 0 },
  questions: questionIds.map(id => ({ id })),
  notes: [],
});

describe('a background folder event', () => {
  it('raises one notice from that folder read alone, naming the folder', () => {
    const notices = noticesFor(
      notificationFacts(read([])),
      notificationFacts(read(['q1'])),
      ALL_ON,
    );
    expect(notices).toHaveLength(1);
    const [notice] = notices;
    if (!notice) throw new Error('no notice');
    const { message, button } = otherFolderNotice(notice, 'api');
    expect(message).toBe(
      'Progress, in another folder (api): 1 new question waiting for you on the Questions tab.',
    );
    expect(button).toBe('Open api');
  });

  it('switching there later raises none: the snapshot diffs against the background baseline', () => {
    const background = notificationFacts(read(['q1']));
    expect(noticesFor(background, notificationFacts(read(['q1'])), ALL_ON)).toEqual([]);
  });
});

describe('the host wiring', () => {
  const host = readFileSync(join(__dirname, 'index.ts'), 'utf8');
  const body = (fn: string) =>
    host.slice(host.indexOf(fn), host.indexOf('\n}\n', host.indexOf(fn)));

  it('a background folder read notifies at once and moves that folder baseline', () => {
    expect(body('async function refreshTabQuestions')).toContain('notifyOtherFolderEvents(s,');
    const notify = body('function notifyOtherFolderEvents');
    expect(notify).toContain('s.lastNotificationFacts = facts');
    expect(notify).toContain('otherFolderNotice(notice, folder)');
  });

  it('its button switches the board to that folder, then shows the Harness', () => {
    const notify = body('function notifyOtherFolderEvents');
    expect(notify).toMatch(/await selectTrackerRoot\(hostContext, s\.root\);\s*showHarness\(\);/);
  });

  it('the active folder notice is unchanged', () => {
    const active = body('function notifyBoardEvents');
    expect(active).toContain(
      "showInformationMessage(`Progress: ${notice.text}`, 'Show the board')",
    );
    expect(active).toContain('if (picked) showHarness();');
  });
});
