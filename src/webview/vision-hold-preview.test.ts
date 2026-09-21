import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { VISION_HOLD_SUMMARY } from '../shared/protocol.ts';
import { QUESTION_PREVIEW_TITLE } from './useBoard.ts';

/**
 * THE HELD TASK SHOWS THE PICTURE IT IS ASKING ABOUT.
 *
 * USER RULING, 2026-09-22: "if no visual capability, forbid attachments, if task already there,
 * make task blocked until user describes what is on image (and let preview it)". The person
 * answering is the only reader the file will ever have, so a question that offers them a filename
 * asks for a description of something they are not looking at.
 *
 * The component is not mounted here (vitest.config.ts: the webview is proven in a browser against
 * `dist/web/preview.html`); what is pinned is the seam — one marker both ends agree on, carried to
 * the board, and read back by the card.
 */
const root = resolve(import.meta.dirname, '../..');
const read = (rel: string): string => readFileSync(resolve(root, rel), 'utf8');

describe('the marker both ends turn on', () => {
  // Neither side may import the other, and a second copy of this string is a preview that silently
  // stops appearing the day one of them is reworded.
  it('is defined once, in shared code', () => {
    expect(read('src/shared/protocol.ts')).toContain(
      `export const VISION_HOLD_SUMMARY = '${VISION_HOLD_SUMMARY}'`,
    );
    const gate = read('src/extension/vision-gate.ts');
    expect(gate).toContain("export { VISION_HOLD_SUMMARY } from '../shared/protocol.ts';");
    expect(gate).not.toContain(`= '${VISION_HOLD_SUMMARY}'`);
  });

  it('reaches the board on the question that carries it', () => {
    expect(read('src/extension/guide.ts')).toContain('summary: q.summary,');
    expect(read('src/shared/protocol.ts')).toMatch(/summary\?: string;\n {2}\/\*\* Done-when/);
  });
});

describe('the question card', () => {
  const row = read('src/webview/components/TaskRow.vue');

  it('paints the files only for a held question that is still open', () => {
    expect(row).toContain('q.summary === VISION_HOLD_SUMMARY');
    expect(row).toContain("questionState(q) === 'open'");
    // Undescribed only: once anything has written the description, the describe-once rule is
    // satisfied and the attachments surface below is where the file belongs.
    expect(row).toContain('!f.description');
  });

  it('uses the same bytes the attachments surface uses, not a second fetch', () => {
    const block = row.slice(row.indexOf('questionFiles(q)'));
    expect(block).toContain('mediaReady(file.id)');
    expect(block).toContain('mediaSrc(file.id)');
    expect(block).toContain('mediaFailed(file.id)');
  });

  // Both are said in WORDS for the same reason the attachments surface says them: a blank space
  // where a screenshot should be tells the reader nothing about which of the two happened.
  it('says waiting and failing out loud', () => {
    const block = row.slice(row.indexOf('questionFiles(q)'));
    expect(block).toContain('loading {{ file.name }}…');
    expect(block).toContain('cannot be shown');
  });

  it('explains itself on hover, in a sentence that is not the label', () => {
    expect(row).toContain('QUESTION_PREVIEW_TITLE');
    expect(QUESTION_PREVIEW_TITLE.length).toBeGreaterThan(80);
    expect(QUESTION_PREVIEW_TITLE).toContain('described');
  });
});
