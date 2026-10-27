import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseEntry } from '../extension/activity.ts';
import { workLogLabel } from './useBoard.ts';

/**
 * A TASK'S WORK LOG IS ON THE TASK CARD.
 *
 * USER REPORT, 2026-09-25: "on Tasks view I see no findings and other progress entries attached
 * (expected under spoiler, as may be many)". The progress / `[finding]` / `[decision]` lines a
 * resuming worker and the validator are briefed with reached the board only through the live
 * activity feed; the card for the task they belong to showed none of them.
 */

const root = resolve(import.meta.dirname, '../..');
const read = (rel: string): string => readFileSync(resolve(root, rel), 'utf8');

describe('the host projects the whole log onto the task', () => {
  it('splits every entry with the feed’s own parser, text untouched', () => {
    expect(parseEntry('[2026-09-25T10:00:00.000Z] [finding] `work_log` is a string array')).toEqual(
      { at: '2026-09-25T10:00:00.000Z', kind: 'finding', text: '`work_log` is a string array' },
    );
    expect(parseEntry('no stamp, still shown')).toEqual({
      at: undefined,
      kind: 'progress',
      text: 'no stamp, still shown',
    });
  });

  it('carries every entry, and nothing for a task with no log', () => {
    const guide = read('src/extension/guide.ts');
    expect(guide).toContain('workLog: workLogOf(t),');
    // Not the brief's window/budget: the card shows the log entire.
    expect(guide).toContain('log.map(e => (isRoutineLogEntry(e) ? { ...parseEntry(e), routine: true } : parseEntry(e)))');
    expect(read('src/shared/protocol.ts')).toMatch(/workLog\?: BoardTaskLogEntry\[\];/);
  });
});

describe('the task card folds it', () => {
  const row = read('src/webview/components/TaskRow.vue');

  it('under a disclosure, rendered only when there is a log', () => {
    expect(row).toMatch(
      /<CollapsibleSection\s+v-if="usefulWorkLog\.length \|\| routineWorkLog\.length"\s+:label="workLogLabel\(usefulWorkLog\)"\s+:title="WORK_LOG_TITLE"\s*>/,
    );
  });

  it('labels each entry by kind and renders its text as markdown', () => {
    expect(row).toContain('ACTIVITY_KIND_COPY[entry.kind].label');
    expect(row).toContain('v-for="(entry, i) in usefulWorkLog"');
    expect(row).toContain('renderMarkdown(logEntryParts(entry.text).head)');
  });

  it('counts the log on the collapsed row', () => {
    expect(row).toContain('n: usefulWorkLog.value.length,');
  });
});

describe('the fold heading', () => {
  it('says how many entries, and how many are findings and decisions', () => {
    expect(
      workLogLabel([
        { kind: 'progress' },
        { kind: 'finding' },
        { kind: 'finding' },
        { kind: 'decision' },
      ]),
    ).toBe('Work log (4) — 2 findings, 1 decision');
    expect(workLogLabel([{ kind: 'progress' }])).toBe('Work log (1)');
  });
});
