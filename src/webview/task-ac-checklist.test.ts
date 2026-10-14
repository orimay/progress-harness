import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  ACS_TITLE,
  acOpenTitle,
  acsHeading,
  acStateLabel,
  acVerifiedTitle,
} from './useBoard.ts';

/**
 * THE ACCEPTANCE CRITERIA READ AS A CHECKLIST.
 *
 * USER REPORT, 2026-09-22: "checklist looks nothing like checklist, neither feels like one". The
 * list painted `AC 1`, `AC 2`, `AC 3` and nothing else — a numbered paragraph list of criteria with
 * no way to see which were already satisfied — because an earlier fix removed a bare `☐` (a
 * checkbox nobody can click, with nothing on screen saying what an unticked one meant) and put
 * nothing in its place. The state itself was never missing: the tracker has kept it per criterion
 * in `TaskRecord.ac_checks` since the `ac` page existed, and the terminal prints it. Only the board
 * dropped it.
 *
 * The Vue component is not mounted here (see vitest.config.ts: the webview is proven in a real
 * browser against `dist/web/preview.html`). What this pins is the chain a browser run cannot lose
 * later without somebody noticing — tracker record → host mapping → protocol → card — and the two
 * rules that removal was right about, which the mark must not re-break: it is not a control, and it
 * never appears without a legend.
 */

const root = resolve(import.meta.dirname, '../..');
const read = (rel: string): string => readFileSync(resolve(root, rel), 'utf8');

/** A tooltip has to be a sentence that explains, not a restatement of the label. */
const explains = (label: string, title: string) => {
  expect(title.trim().length, `"${label}" has an empty explanation`).toBeGreaterThan(24);
  expect(title.trim().toLowerCase()).not.toBe(label.trim().toLowerCase());
};

describe('the host sends the state, not just the count', () => {
  const guide = read('src/extension/guide.ts');

  it('reads the tracker’s own durable per-AC record off the row it already has', () => {
    expect(guide).toContain('acChecks: t.ac_checks?.length');
    expect(guide).toContain('.map(c => ({ ac: c.ac, checked: c.checked, result: c.result, ...(c.judgement ? { judgement: c.judgement } : {}), ...(c.subtask ? { subtask: c.subtask } : {}) }))');
  });

  it('sends nothing at all for a task nobody has verified', () => {
    // Absent, never `[]`: a task with zero checks is the normal state of unworked work, and the
    // heading must not start counting on it.
    expect(guide).toMatch(/acChecks: t\.ac_checks\?\.length[\s\S]*?: undefined,/);
  });

  it('carries the EVIDENCE with the state, so a tick can be checked and not just believed', () => {
    const protocol = read('src/shared/protocol.ts');
    expect(protocol).toContain('export interface BoardTaskAcCheck');
    expect(protocol).toMatch(/ac: number;/);
    expect(protocol).toMatch(/checked: string;/);
    expect(protocol).toMatch(/result: string;/);
    expect(protocol).toMatch(/acChecks\?: BoardTaskAcCheck\[\];/);
  });
});

describe('the task card paints one state per criterion', () => {
  const row = read('src/webview/components/TaskRow.vue');

  it('keys the state by the SAME 1-based number the list already paints', () => {
    expect(row).toContain('new Map((props.task.acChecks ?? []).map(c => [c.ac, c]))');
    expect(row).toContain('const acVerified = (index: number): boolean => acChecks.value.has(index + 1);');
  });

  it('marks every criterion, closed or open, in a column of its own', () => {
    expect(row).toContain(`ui.acMark({ verified: acVerified(i) })`);
    expect(row).toContain(`{{ acVerified(i) ? '✓' : '○' }}`);
  });

  it('never carries the state on colour alone', () => {
    // The glyphs differ, the mark says its state in a word for a screen reader, and the number
    // itself changes tone — three carriers, none of them a hue.
    expect(row).toContain('<span class="sr-only">{{ acStateLabel(acVerified(i)) }}</span>');
    expect(row).toContain('ui.acIndex({ verified: acVerified(i) })');
    expect(row).toMatch(/verified: \{\s*\n\s*true: \{\s*\n\s*acMark: 'text-emerald-400',/);
  });

  it('does not bring back a control nobody can use', () => {
    // The ☐ was removed because it read as a clickable checkbox. The mark is a plain span: no
    // handler, and no input or button is ever painted into the criteria list. (The glyph itself
    // still appears in this file's comments — that is the history, not a rendered box.)
    expect(row).toMatch(/<span\s*\n\s*:class="ui\.acMark/);
    expect(row).not.toMatch(/acMark[\s\S]{0,400}(@click|<input|<button)/);
    expect(row).not.toMatch(/\{\{[^}]*☐/);
  });

  it('counts the closed ones in the heading, which is the legend the ☐ never had', () => {
    expect(row).toContain(
      'acsHeading(props.task.acsTotal ?? props.task.acs.length, acChecks.size)',
    );
    expect(row).toContain(':title="ACS_TITLE"');
  });
});

describe('the words it paints', () => {
  it('says how many are done only once any are', () => {
    expect(acsHeading(3, 0)).toBe('Acceptance criteria (3)');
    expect(acsHeading(3, 2)).toBe('Acceptance criteria (3, 2 verified)');
  });

  it('reads the evidence out under the mark that claims it', () => {
    const title = acVerifiedTitle(0, { checked: 'npm test -- ac-page', result: '12 passed' });
    expect(title).toContain('AC 1');
    expect(title).toContain('npm test -- ac-page');
    expect(title).toContain('12 passed');
  });

  it('says what an UNMARKED one means — the thing the ☐ never said', () => {
    expect(acOpenTitle(1)).toContain('AC 2');
    expect(acOpenTitle(1)).toContain('not verified yet');
    // And that it is not ticked from here: the mark is a record of work, not a control.
    expect(acOpenTitle(1)).toContain('cannot be ticked from here');
    expect(ACS_TITLE).toContain('not a control');
  });

  it('names both states in words', () => {
    expect(acStateLabel(true)).toBe('Verified');
    expect(acStateLabel(false)).toBe('Not verified');
  });

  it('explains every label it paints', () => {
    explains('Acceptance criteria', ACS_TITLE);
    explains('✓', acVerifiedTitle(0, { checked: 'read src/x.ts:1-20', result: 'the line is there' }));
    explains('○', acOpenTitle(0));
    // The two marks must not read as the same thing.
    expect(acOpenTitle(0)).not.toBe(
      acVerifiedTitle(0, { checked: 'read src/x.ts:1-20', result: 'the line is there' }),
    );
  });
});

describe('the browser preview can actually show the difference', () => {
  it('ships a fixture with a MIX of closed and open criteria', () => {
    const snapshot = read('src/webview/preview/snapshot.js');
    expect(snapshot).toContain('acChecks: [');
    // Two of the fixture's three criteria, so the preview shows a tick, a ring and a count — a
    // fixture where every criterion is in one state cannot show whether they are told apart.
    expect(snapshot).toMatch(/acsTotal: 3,[\s\S]*?ac: 1,[\s\S]*?ac: 3,/);
  });
});
