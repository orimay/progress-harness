import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { blockedByLabel, blockedByTitle, childrenLabel, childrenSpoken, childrenTitle, parentTitle } from './useBoard.ts';

/**
 * A TASK ROW NAMES ITS RELATIONS WITHOUT BEING OPENED.
 *
 * Measured on the preview fixture in a real browser before this, the row for `1pqhc8` painted
 * `▲ ▼ ▸ open Lane section is unreadable 1pqhc8 ui 1 linked` — a task that is one piece of a bigger
 * one AND stalled behind another task, and the row said neither. The tracker has always known both
 * (`{"page":"show"}` prints the parent, the subtask list and the blockers); the board simply never
 * received them.
 *
 * Measured after, same fixture, same browser (380px viewport, rows COLLAPSED):
 *   wgsyhj  … 3 attachments | 2 subtasks left  (now `<done>/<total> subtasks done`)
 *   1pqhc8  … 1 linked | part of Model and effort must be one-click and switchable while workers
 *             run | waiting on Task view leads with the long description; rework the layout
 *
 * The Vue component is not mounted here (see vitest.config.ts: the webview is proven in a real
 * browser against `dist/web/preview.html`). What this pins is what a browser run cannot lose later
 * without somebody noticing: the chips are fed from the fields the host sends, they survive the
 * card being expanded, and they reach a screen reader as well as an eye.
 */

const root = resolve(import.meta.dirname, '../..');
const read = (rel: string): string => readFileSync(resolve(root, rel), 'utf8');
const row = read('src/webview/components/TaskRow.vue');
const protocol = read('src/shared/protocol.ts');

describe('what the chips are fed from', () => {
  it('reads the three relations off the task the host sends', () => {
    expect(row).toContain('const parent = props.task.parent;');
    expect(row).toContain('const total = props.task.subtasksTotal ?? 0;');
    expect(row).toContain('const blockers = props.task.blockedBy ?? [];');
  });

  it('carries the fields on the protocol both ends import', () => {
    // A painting gap on top of a protocol gap: none of the three existed on `BoardTask`, so no
    // amount of template work could have shown them.
    expect(protocol).toContain('parent?: BoardTaskRef;');
    expect(protocol).toContain('children?: number;');
    expect(protocol).toContain('subtasksTotal?: number;');
    expect(protocol).toContain('blockedBy?: BoardTaskRef[];');
  });

  it('names the other task rather than printing its id', () => {
    // `part of av16v0` says a parent exists and nothing about what it is, so the row still has to
    // be left to find out — which is the cost the chip was added to remove.
    expect(row).toContain('label: `part of ${parent.summary}`');
    expect(row).toContain('label: blockedByLabel(blockers)');
  });
});

describe('what the chips do not do', () => {
  /** The facet counts above them are collapsed-only, because the open card re-prints every one
   *  under its own heading. A relation has no such section: gating it the same way would mean
   *  OPENING a row loses the one thing that says what it belongs to. */
  it('is painted whether the card is open or shut', () => {
    expect(row).toContain('v-if="relations.length"');
    expect(row).not.toContain('v-if="!open && relations.length"');
  });

  it('drops a relation a task does not have instead of painting an empty chip', () => {
    // A chip for a task with no subtasks at all and a bare `part of` both spend a line of a 360px row to say nothing.
    expect(row).toContain('if (total)');
    expect(row).toContain('if (blockers.length)');
  });
});

describe('what a screen reader is told', () => {
  /** An `aria-label` REPLACES the element's content, so a chip painted inside the header button
   *  that is not said in the label reaches nobody at all. */
  it('says every chip in the header button’s own name', () => {
    expect(row).toContain('for (const relation of relations.value) said.push(relation.spoken);');
    expect(row).toContain(':aria-label="headerLabel"');
  });

  it('says the facet counts only while the row is shut, as before', () => {
    expect(row).toContain("if (!open.value && facetsSpoken.value) said.push(facetsSpoken.value);");
  });
});

describe('the words themselves', () => {
  it('names one blocker, and counts the rest rather than listing them', () => {
    // Four titles in one chip is longer than the row it sits under; the tooltip names them all.
    expect(blockedByLabel([{ summary: 'Ship the envelope' }])).toBe('waiting on Ship the envelope');
    expect(
      blockedByLabel([{ summary: 'Ship the envelope' }, { summary: 'Agree the shape' }]),
    ).toBe('waiting on Ship the envelope +1 more');
  });

  it('says how many subtasks are done out of how many there are', () => {
    expect(childrenLabel(1, 3)).toBe('1/3 subtasks done');
    expect(childrenLabel(0, 4)).toBe('0/4 subtasks done');
    expect(childrenLabel(3, 3)).toBe('3/3 subtasks done');
  });

  it('counts subtasks in the singular when there is one', () => {
    expect(childrenLabel(1, 1)).toBe('1/1 subtask done');
    expect(childrenLabel(0, 1)).toBe('0/1 subtask done');
  });

  it('says the same done-of-total in the tooltip and to a screen reader', () => {
    expect(childrenTitle(1, 3)).toContain('1 of 3 subtasks');
    expect(childrenTitle(1, 1)).toContain('1 of 1 subtask');
    expect(childrenTitle(3, 3)).not.toContain('cannot finish until');
    expect(row).toContain('spoken: childrenSpoken(done, total)');
    expect(childrenSpoken(1, 3)).toBe('1 of 3 subtasks done');
    expect(childrenSpoken(1, 1)).toBe('1 of 1 subtask done');
  });

  /** Every chip is a shorthand, and a shorthand a reader has to guess at is worse than none. Each
   *  tooltip says in a sentence what the chip means — including that a wait is a STALL, which is
   *  the one thing the row's own amber `open` pill actively denies. */
  it('explains each chip in a sentence', () => {
    expect(parentTitle('Rework the board', 'av16v0')).toContain('one piece of');
    expect(childrenTitle(1, 3)).toContain('cannot finish until');
    expect(blockedByTitle([{ id: 'av16v0', summary: 'Rework the board' }])).toContain(
      'stalled, not merely unclaimed',
    );
  });
});
