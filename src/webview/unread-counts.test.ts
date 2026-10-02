import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * A COUNT NOBODY READ IS NOT ZERO.
 *
 * USER REPORT, 2026-09-17: the board printed "0 ready to work, 0 being worked on, 0 being checked,
 * 0 questions" over a tracker that held 46 open tasks, one task in validation and one unanswered
 * question. `boardCounts` THROWS when the tracker cannot answer (tracker/runtime.ts says so in as
 * many words, after an earlier round of this same bug), `getBoardData` turns that into `null` —
 * and the host then wrote zeros into the snapshot, which is the picture an empty folder draws.
 *
 * Components are not mounted here, per this suite's convention (see answered-questions-surface);
 * what is pinned is the seam: no `?? 0` on a tracker-sourced count, and a tile that prints a dash.
 */
const root = resolve(import.meta.dirname, '../..');
const read = (rel: string): string => readFileSync(resolve(root, rel), 'utf8');

describe('an unread count is never printed as zero', () => {
  it('sends null, not 0, for every count the tracker did not answer', () => {
    const host = read('src/extension/index.ts');
    for (const key of [
      'open',
      'active',
      'validating',
      'parked',
      'questions',
      'triaging',
      'unprocessed',
    ])
      expect(host).toContain(`${key}: counts?.${key} ?? null`);
    // The one count the HOST owns: it is known whether or not the tracker answered.
    expect(host).toContain('doneSession: s.activity.doneThisSession()');
  });

  it('types those counts as nullable, so a zero cannot be reintroduced silently', () => {
    const protocol = read('src/shared/protocol.ts');
    expect(protocol).toContain('open: null | number');
    expect(protocol).toContain('questions: null | number');
    expect(protocol).toContain('doneSession: number;');
  });

  it('prints a dash and says why, instead of a number nobody read', () => {
    const flow = read('src/webview/components/FlowTab.vue');
    expect(flow).toContain("data.count === null ? '—' : String(data.count)");
    expect(flow).toContain('data.count === null ? NOT_READ_TITLE : data.stop.title');
  });
});
