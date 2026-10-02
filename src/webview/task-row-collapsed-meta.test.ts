import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  acProgressTitle,
  attachmentsCountTitle,
  filesTitle,
  linkedTitle,
  notesCountTitle,
  tagTitle,
  taskMessagesCountTitle,
} from './useBoard.ts';

/**
 * A COLLAPSED TASK ROW SAYS WHAT THE TASK IS.
 *
 * Measured on the preview fixture before this: the row for `wgsyhj` painted exactly
 * `▲ ▼ ▸ open <title> wgsyhj` — a state, a title and six characters of id. The task carried tags
 * `ui` and `workers`, three acceptance criteria with two of them closed, 2 linked items, 4 files,
 * 3 context notes, 2 originating messages and 3 attachments, and NONE of it reached the row: every
 * one of those was rendered inside the `v-if="open"` half of the card. So finding which work was
 * nearly done, or which carried context nobody had read, meant opening every row in turn.
 *
 * The Vue component is not mounted here (see vitest.config.ts: the webview is proven in a real
 * browser against `dist/web/preview.html`, and it was — the collapsed row's innerText now carries
 * `2/3`, `ui`, `workers`, `2 linked`, `4 files`, `3 notes`, `2 messages`, `3 attachments`). What
 * this pins is what a browser run cannot lose later without somebody noticing: the strip is fed
 * from the counts the host ALREADY sends, it is painted only while the row is shut, and it reaches
 * a screen reader as well as an eye.
 */

const root = resolve(import.meta.dirname, '../..');
const read = (rel: string): string => readFileSync(resolve(root, rel), 'utf8');
const row = read('src/webview/components/TaskRow.vue');

describe('what the strip is fed from', () => {
  // Every one of these is already on BoardTask and already sent for every task in the snapshot —
  // this was a painting gap, not a protocol one, and it must not become one.
  it('reads the counts off the task the host already sent', () => {
    expect(row).toContain("n: props.task.linked ?? 0");
    expect(row).toContain("n: props.task.files ?? 0");
    expect(row).toContain("n: props.task.notes?.length ?? 0");
    expect(row).toContain("n: props.task.messages?.length ?? 0");
    expect(row).toContain("n: props.task.attachments?.length ?? 0");
  });

  it('counts the criteria the same way the expanded heading does', () => {
    // `acsTotal` with the list length as the fallback, and the verified count off the SAME
    // `acChecks` map the checklist below ticks from — so `2/3` on the row and "3, 2 verified" in
    // the open card cannot drift apart.
    expect(row).toContain('const acsTotal = computed(() => props.task.acsTotal ?? props.task.acs?.length ?? 0)');
    expect(row).toContain('const acsVerified = computed(() => acChecks.value.size)');
  });

  it('drops a count that is zero instead of painting it', () => {
    // `0 notes` spends a line of a 360px row to say a task has none of something.
    expect(row).toContain('.filter(c => c.n > 0)');
  });

  it('paints no strip at all on a task that has nothing to say', () => {
    expect(row).toContain(
      '() => acsTotal.value > 0 || !!props.task.tags?.length || counts.value.length > 0,',
    );
    expect(row).toContain('v-if="!open && hasFacets"');
  });
});

describe('what the strip does not do', () => {
  it('is painted only while the row is shut', () => {
    // Open, every one of these is printed by the section it belongs to — `acsHeading` counts the
    // criteria, the notes/messages/attachments headings carry their own counts, and the meta footer
    // carries the tags with linked and files beside them. Painting both would print each fact twice
    // on one card.
    expect(row).toContain('v-if="!open && hasFacets"');
    expect(row).toContain('acsHeading(props.task.acsTotal ?? props.task.acs.length, acChecks.size)');
    expect(row).toContain(':label="`Context added (${props.task.notes.length})`"');
    expect(row).toContain(':label="`Attachments (${props.task.attachments.length})`"');
  });

  it('leaves the priority rank off the row', () => {
    // It is on BoardTask, but the list is already sorted by that rank and the row carries the two
    // arrows that change it: the number would only restate the row's own position.
    const header = row.slice(row.indexOf('<template>'), row.indexOf('v-if="open"'));
    expect(header).not.toContain('priorityTitle');
  });

  it('wraps rather than clipping, because this is a 360px sidebar first', () => {
    expect(row).toContain("facets: 'relative z-[1] flex items-center gap-x-2 gap-y-1 flex-wrap min-w-0'");
  });
});

describe('what the strip says', () => {
  // The header is a <button> carrying an `aria-label`, and a label REPLACES the element's content
  // for a screen reader — so a strip painted inside it reaches an eye and nothing else unless the
  // label says it too. Said in sentences: "2/3" read aloud is two numbers with no noun.
  it('reaches a screen reader as well as an eye', () => {
    expect(row).toContain('const facetsSpoken = computed(()');
    expect(row).toContain('`${acsVerified.value} of ${acsTotal.value} acceptance criteria verified`');
    // The label itself is assembled by `headerLabel`, which the relation chips also feed into —
    // it used to be an inline expression here, and could not stay one once a second thing painted
    // inside the button needed saying. Still said ONLY while the row is shut, because that is the
    // only time the strip is painted (see `task-relations.test.ts` for the other half).
    expect(row).toContain("if (!open.value && facetsSpoken.value) said.push(facetsSpoken.value);");
    expect(row).toContain(':aria-label="headerLabel"');
  });

  it('gives every facet a sentence that explains it', () => {
    const titles: [string, string][] = [
      ['2/3', acProgressTitle(2, 3)],
      ['3/3', acProgressTitle(3, 3)],
      ['ui', tagTitle('ui')],
      ['2 linked', linkedTitle(2)],
      ['4 files', filesTitle(4)],
      ['3 notes', notesCountTitle(3)],
      ['2 messages', taskMessagesCountTitle(2)],
      ['3 attachments', attachmentsCountTitle(3)],
    ];
    for (const [label, title] of titles) {
      expect(title.trim().length, `"${label}" has an empty explanation`).toBeGreaterThan(24);
      expect(title.trim().toLowerCase(), `"${label}" only restates itself`).not.toBe(
        label.toLowerCase(),
      );
    }
  });

  it('says one and many apart', () => {
    expect(notesCountTitle(1)).toContain('1 context note ');
    expect(notesCountTitle(3)).toContain('3 context notes ');
    expect(taskMessagesCountTitle(1)).toContain('1 originating message ');
    expect(taskMessagesCountTitle(2)).toContain('2 originating messages ');
    expect(attachmentsCountTitle(1)).toContain('1 file ');
    expect(attachmentsCountTitle(3)).toContain('3 files ');
  });

  it('says a finished checklist is finished in words, not only in green', () => {
    expect(acProgressTitle(3, 3)).toContain('All 3 acceptance criteria are verified');
    expect(acProgressTitle(2, 3)).toContain('2 of 3');
    expect(acProgressTitle(2, 3)).toContain('the rest carry nothing yet');
  });
});
