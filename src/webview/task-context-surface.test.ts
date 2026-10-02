import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { taskNotes } from '../tracker/dx-notes.ts';
import {
  NOTE_MEASURED_THEN_TITLE,
  noteHandleTitle,
  noteIndexTitle,
  noteRetiredTitle,
  NOTES_TITLE,
} from './useBoard.ts';

/**
 * THE CONTEXT ON A TASK IS ON THE TASK CARD.
 *
 * USER REPORT, 2026-09-21: "task view doesn't show all the relevant things — context added,
 * attachments, message that caused it, questions and answers". The first of those is this file:
 * everything added to a task after it was filed lives in one append-only `dx_notes` blob, and the
 * only reader was `console.log` — a person reading a task on the board saw none of it.
 *
 * The Vue component is not mounted here (see vitest.config.ts: the webview is proven in a real
 * browser against `dist/web/preview.html`). What this pins is the seam a browser run cannot fail on
 * later without somebody noticing — the ONE fold, and the four places the notes have to be named
 * for them to reach the screen at all.
 */

const root = resolve(import.meta.dirname, '../..');
const read = (rel: string): string => readFileSync(resolve(root, rel), 'utf8');

/** A tooltip has to be a sentence that explains, not a restatement of the label. */
const explains = (label: string, title: string) => {
  expect(title.trim().length, `"${label}" has an empty explanation`).toBeGreaterThan(24);
  expect(title.trim().toLowerCase()).not.toBe(label.trim().toLowerCase());
};

describe('the fold the board and the terminal share', () => {
  const blob = [
    'The picker has to cover the validate lane too.',
    'Ran the suite as it stands: 3 tests fail.',
    '[RETIRED - superseded by dx45af07] Use a native <select> for the list.',
  ].join('\n');

  it('reads the blob oldest first, one note per appended block', () => {
    expect(taskNotes(blob).map(n => n.text)).toEqual([
      'The picker has to cover the validate lane too.',
      'Ran the suite as it stands: 3 tests fail.',
      'Use a native <select> for the list.',
    ]);
  });

  it('carries the handle an agent is told to quote back', () => {
    // Derived from the note's own text, so it is the same handle the tracker prints.
    for (const note of taskNotes(blob)) expect(note.id).toMatch(/^dx[0-9a-f]{6}$/);
  });

  it('joins the INLINE retirement marker, so a retired note cannot paint as a live one', () => {
    const retired = taskNotes(blob)[2];
    expect(retired?.supersededBy).toBe('dx45af07');
    // The marker is stripped from the text — it is rendered as a labelled state, not as prose.
    expect(retired?.text).not.toContain('RETIRED');
  });

  it('marks the note that states a measurement and no way to re-take it', () => {
    expect(taskNotes(blob).map(n => n.measuredThen)).toEqual([false, true, false]);
  });

  it('says nothing at all for a task nobody has added context to', () => {
    expect(taskNotes(undefined)).toEqual([]);
    expect(taskNotes('')).toEqual([]);
    // Blank lines are separators, never empty notes.
    expect(taskNotes('one\n\ntwo')).toHaveLength(2);
  });
});

describe('there is only ONE parser of dx_notes', () => {
  it('has the step pages read through it instead of splitting the blob themselves', () => {
    // `noteLines` is what a terminal prints; it is the same fold the board paints, so the two
    // cannot show a different set, a different order, or a different verdict on one note.
    expect(read('src/tracker/step.ts')).toContain("} from './dx-notes.ts';");
    expect(read('src/tracker/step.ts')).toContain('const shown = taskNotes(notes).filter(');
  });

  it('never re-parses it in the webview, which has neither the hash nor the marker', () => {
    const row = read('src/webview/components/TaskRow.vue');
    expect(row).not.toContain('dx_notes');
    expect(row).not.toContain('RETIRED - superseded by');
  });
});

describe('the host projects the notes onto the snapshot', () => {
  it('folds them with the tracker’s own function', () => {
    const guide = read('src/extension/guide.ts');
    expect(guide).toContain("import { taskNotes } from '../tracker/dx-notes.ts';");
    expect(guide).toContain('notes: notesOf(t),');
    // Absent, never `[]`: the card must not paint a "Context added (0)" heading on the thousands
    // of tasks nobody has enriched.
    expect(guide).toContain('return notes.length > 0 ? notes : undefined;');
  });

  it('keeps the note’s id, text, retirement and measured-then mark as separate fields', () => {
    const protocol = read('src/shared/protocol.ts');
    expect(protocol).toContain('export interface BoardTaskNote');
    expect(protocol).toMatch(/supersededBy\?: string;/);
    expect(protocol).toMatch(/measuredThen: boolean;/);
    expect(protocol).toMatch(/notes\?: BoardTaskNote\[\];/);
  });
});

describe('the task card paints them', () => {
  const row = read('src/webview/components/TaskRow.vue');

  it('gives the context its own counted section', () => {
    expect(row).toContain(':label="`Context added (${props.task.notes.length})`"');
    expect(row).toContain('v-if="props.task.notes?.length"');
  });

  it('numbers them the way the tracker numbers them, and renders each as markdown', () => {
    expect(row).toContain('noteIndexTitle(i, props.task.notes.length)');
    expect(row).toContain('renderMarkdown(entry.text)');
  });

  it('says in WORDS that a retired note is not to be acted on, and steps its prose back', () => {
    expect(row).toContain('retired — superseded by {{ entry.supersededBy }}');
    expect(row).toContain('noteRetiredTitle(entry.supersededBy)');
    // Colour is never the only carrier: the pill says it, and the strike-through only repeats it.
    expect(row).toMatch(/retired: \{\s*\n\s*true: \{ prose: 'line-through decoration-zinc-450 text-zinc-400' \}/);
    // And the step back is a COLOUR on the prose, never an opacity on the whole item: an opacity
    // multiplies down the note's own muted meta (handle, index chip) too, which measured 3.3:1 and
    // 2.9:1 — under WCAG AA — while the prose it was aimed at had contrast to spare.
    expect(row).not.toContain("noteItem: 'opacity-60'");
  });

  it('marks a measured-then note where it is READ', () => {
    expect(row).toContain('entry.measuredThen');
    expect(row).toContain('NOTE_MEASURED_THEN_TITLE');
  });

  it('explains every label it paints', () => {
    explains('Context added', NOTES_TITLE);
    explains('1', noteIndexTitle(0, 3));
    explains('dx45af07', noteHandleTitle('dx45af07'));
    explains('retired', noteRetiredTitle('dx45af07'));
    explains('measured then', NOTE_MEASURED_THEN_TITLE);
    // The two warnings must not read as the same thing.
    expect(noteRetiredTitle('dx45af07')).not.toBe(NOTE_MEASURED_THEN_TITLE);
  });
});

describe('the preview fixture', () => {
  const fixture = read('src/webview/preview/snapshot.js');

  it('carries one note of each shape, so the browser run has all three to show', () => {
    expect(fixture).toContain('notes: [');
    expect(fixture).toContain('supersededBy:');
    expect(fixture).toContain('measuredThen: true');
  });

  it('carries the handles the real fold would derive, not made-up ones', () => {
    // A fixture whose ids could not have come from its own text teaches the wrong shape.
    const text =
      'Ran the suite against the picker as it stands: 3 tests fail on the effort level, none on the model.';
    const [note] = taskNotes(text);
    expect(note?.measuredThen).toBe(true);
    expect(fixture).toContain(`id: '${note?.id}'`);
  });
});
