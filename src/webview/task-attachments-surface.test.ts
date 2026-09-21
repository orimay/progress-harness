import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { humanSize } from './paste-images.ts';
import {
  ATTACHMENT_UNDESCRIBED_TITLE,
  attachmentHandleTitle,
  attachmentKindTitle,
  ATTACHMENTS_TITLE,
} from './useBoard.ts';

/**
 * THE FILES ON A TASK ARE ON THE TASK CARD.
 *
 * USER REPORT, 2026-09-21: "task view doesn't show all the relevant things — context added,
 * attachments, message that caused it, questions and answers". This file is the attachments half:
 * a screenshot pasted into the capture box is stored in the tracker database (user ruling
 * `q9ia45k`) and was listed only by `guide attachment list` in a terminal, so a task whose whole
 * point was an image read on the board as a task with no image at all.
 *
 * The Vue component is not mounted here (see vitest.config.ts: the webview is proven in a real
 * browser against `dist/web/preview.html`). What this pins is the seam a browser run cannot fail on
 * later without somebody noticing — every place the attachments have to be named for them to reach
 * the screen, and the one rule that keeps the board cheap: the BYTES never travel.
 */

const root = resolve(import.meta.dirname, '../..');
const read = (rel: string): string => readFileSync(resolve(root, rel), 'utf8');

/** A tooltip has to be a sentence that explains, not a restatement of the label. */
const explains = (label: string, title: string) => {
  expect(title.trim().length, `"${label}" has an empty explanation`).toBeGreaterThan(24);
  expect(title.trim().toLowerCase()).not.toBe(label.trim().toLowerCase());
};

describe('the snapshot carries the files, never the bytes', () => {
  const protocol = read('src/shared/protocol.ts');

  it('names each file, its kind, its size and what an earlier reader made of it', () => {
    expect(protocol).toContain('export interface BoardTaskAttachment');
    for (const field of ['id: string;', 'name: string;', 'mime: string;', 'size: number;'])
      expect(protocol).toContain(field);
    expect(protocol).toMatch(/description\?: string;/);
    expect(protocol).toMatch(/attachments\?: BoardTaskAttachment\[\];/);
  });

  it('has NO bytes field on it, and the read that fills it omits them', () => {
    // One stored file runs to 12 MB and this snapshot is re-sent on every tracker change, so the
    // base64 must not be able to get onto it even by accident.
    const shape = /export interface BoardTaskAttachment \{[\s\S]*?\n\}/.exec(protocol)?.[0] ?? '';
    expect(shape).not.toMatch(/\bdata\b/);
    expect(read('src/tracker/db/board-read.ts')).toContain('SELECT * OMIT data FROM $attRefs');
  });
});

describe('the host reads them with the rest of the board', () => {
  it('reads the files inside the ONE board transaction, not once per card', () => {
    // A per-task query would be one round trip per row on screen, and each would see a different
    // instant — the exact thing `readBoard` exists to prevent.
    const boardRead = read('src/tracker/db/board-read.ts');
    expect(boardRead).toContain("import { foldTaskAttachments } from './attachments.ts';");
    expect(boardRead).toContain('attachments: foldTaskAttachments(rows.live, rows.messages,');
  });

  it('treats a missing attachment row set as an unread board, like every other set', () => {
    // `ROW_SETS` is what turns "the query answered without them" into an error instead of a card
    // that quietly claims the task has no files.
    const boardRead = read('src/tracker/db/board-read.ts');
    const rowSets = /const ROW_SETS = \[[\s\S]*?\] as const;/.exec(boardRead)?.[0] ?? '';
    expect(rowSets).toContain("'messages'");
    expect(rowSets).toContain("'attachments'");
  });

  it('projects them onto the task, absent rather than empty', () => {
    const guide = read('src/extension/guide.ts');
    expect(guide).toContain('attachments: attachmentsOf(t, board.attachments),');
    // Absent, never `[]`: nearly every task in a real tracker carries no files, and none of them
    // may paint an "Attachments (0)" heading.
    expect(guide).toContain('if (rows.length === 0) return undefined;');
  });
});

describe('the task card paints them', () => {
  const row = read('src/webview/components/TaskRow.vue');

  it('gives the files their own counted section', () => {
    expect(row).toContain('Attachments ({{ props.task.attachments.length }})');
    expect(row).toContain('v-if="props.task.attachments?.length"');
  });

  it('shows the name, the size and the id a command takes', () => {
    expect(row).toContain('{{ file.name }}');
    expect(row).toContain('humanSize(file.size)');
    expect(row).toContain('att:{{ file.id }}');
  });

  it('renders the description as markdown — it is prose an agent wrote', () => {
    expect(row).toContain('renderMarkdown(file.description)');
  });

  it('says in WORDS that nobody has opened a file yet, instead of leaving a blank', () => {
    expect(row).toContain('not described yet');
    expect(row).toContain('ATTACHMENT_UNDESCRIBED_TITLE');
  });

  it('explains every label it paints', () => {
    explains('Attachments', ATTACHMENTS_TITLE);
    explains('att:q1x8wd2m', attachmentHandleTitle('q1x8wd2m'));
    explains('278 KB', attachmentKindTitle('image/png', '278 KB'));
    explains('not described yet', ATTACHMENT_UNDESCRIBED_TITLE);
    // The handle tooltip has to carry the command, or the id is a label with nowhere to go.
    expect(attachmentHandleTitle('q1x8wd2m')).toContain('guide attachment open q1x8wd2m');
  });

  it('formats the size with the webview’s own formatter, not a second one', () => {
    expect(row).toContain("import { humanSize } from '../paste-images';");
    expect(humanSize(284_517)).toBe('278 KB');
  });
});

describe('the preview fixture', () => {
  const fixture = read('src/webview/preview/snapshot.js');

  it('carries one described file and one nobody has opened, so the browser run has both', () => {
    expect(fixture).toContain('attachments: [');
    expect(fixture).toContain("name: 'board-model-picker.png'");
    expect(fixture).toContain("name: 'clipboard-2.png'");
    // The second one must have NO description — that is the whole point of it being there.
    const second = fixture.slice(fixture.indexOf("name: 'clipboard-2.png'"));
    expect(second.slice(0, second.indexOf('],'))).not.toContain('description:');
  });
});
