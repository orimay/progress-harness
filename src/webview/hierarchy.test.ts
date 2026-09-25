import { readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { HEADING, SURFACE } from './hierarchy';

/**
 * VISUAL HIERARCHY, PINNED AT THE VOCABULARY — the same job `contrast-palette.test.ts` does for
 * colour, for the axis colour cannot carry.
 *
 * USER REPORT, 2026-09-22: "everything scans like a shitty mess … no visual hierarchy at all." The
 * cause was not a bad choice anywhere; it was that there was no choice to make. Twenty-one
 * components each wrote their own `tv({...})` slots, and each independently reached for the same
 * `rounded-xl border border-zinc-800/70 bg-zinc-900/40 p-3` panel and the same
 * `text-xs uppercase text-zinc-400` caption — so a settings strip, a counts grid and the one
 * section a screen exists FOR came out identical, and no screen had a focal point.
 *
 * Nothing here renders. These are the three claims that stop the same drift returning: the levels
 * differ from each other, one component does not quietly re-declare a level by hand, and a screen
 * does not end up with two focal points (which is none).
 */

const webview = resolve(import.meta.dirname);

const componentSources = (): { name: string; body: string }[] =>
  readdirSync(resolve(webview, 'components'))
    .filter(f => f.endsWith('.vue'))
    .map(name => ({ name, body: readFileSync(resolve(webview, 'components', name), 'utf8') }));

describe('the board keeps three distinguishable levels of visual weight', () => {
  it('draws each surface level differently from the others', () => {
    // Fill and padding, not just border colour: two panels a reader has to compare border tints to
    // tell apart are two panels of the same weight. The lead rung also carries a shadow, which is
    // the one cue that survives a screenshot scaled down to a thumbnail.
    expect(SURFACE.lead).toContain('bg-zinc-900 ');
    expect(SURFACE.lead).toContain('p-4');
    expect(SURFACE.lead).toMatch(/shadow-/);
    expect(SURFACE.panel).toContain('bg-zinc-900/40');
    expect(SURFACE.panel).toContain('p-3');
    expect(SURFACE.panel).not.toMatch(/shadow-/);
    // The quiet rung carries NO border at all — that is what takes it out of the competition.
    expect(SURFACE.quiet).not.toMatch(/\bborder\b/);
    expect(new Set([SURFACE.lead, SURFACE.panel, SURFACE.quiet]).size).toBe(3);
  });

  it('gives a label its own rung under the thing it names', () => {
    // Primary text and sentence case for the one section a screen is for; a dim uppercase caption
    // for an ordinary panel; a dimmer, smaller one for a group inside a panel. A label painted at
    // its content's weight is how the expanded task view became a wall of seven identical headings.
    expect(HEADING.lead).toContain('text-zinc-100');
    expect(HEADING.lead).not.toContain('uppercase');
    expect(HEADING.panel).toContain('text-zinc-400');
    expect(HEADING.panel).toContain('uppercase');
    expect(HEADING.group).toContain('text-zinc-450');
    expect(HEADING.group).toContain('uppercase');
    expect(new Set([HEADING.lead, HEADING.panel, HEADING.group]).size).toBe(3);
  });

  it('declares each level in one place instead of by hand in a component', () => {
    // The exact literals the twenty-one components had converged on. A new one written out longhand
    // is a level that no longer moves when this file moves it, which is how they drifted level.
    const BY_HAND: { literal: string; token: string }[] = [
      { literal: 'border-zinc-800/70 bg-zinc-900/40 p-3', token: 'SURFACE.panel' },
      { literal: 'text-zinc-400 uppercase tracking-wide', token: 'HEADING.panel' },
    ];
    const offenders: string[] = [];
    for (const { name, body } of componentSources())
      for (const { literal, token } of BY_HAND)
        if (body.includes(literal)) offenders.push(`components/${name}: use ${token}, not "${literal}"`);
    expect(offenders, `a hierarchy level re-declared by hand:\n${offenders.join('\n')}`).toEqual([]);
  });

  it('gives each screen at most one focal point', () => {
    // ONE lead surface per screen. `RightNowPanel` is the Board tab's (is anything running, and the
    // control that starts it); `QuestionCard` is the Questions tab's (a worker is stopped until this
    // is answered); `NoteCard` is the Answers tab's (Claude's reply to something the user asked —
    // user ruling, 2026-09-22, that this is the direction they were waiting on; the card was carved
    // out of `AnswersTab.vue` when a note gained its own follow-up box, and the lead surface went
    // with it). `FindingCard` is the Findings tab's (a worker's finding that becomes work only when
    // the user approves it; the tab's settings strip sits on the `quiet` rung under it). Each is one card per row on a tab that holds nothing else, never two kinds of card
    // competing. Every other component is `panel` or `quiet`. A FOURTH name appearing here is a
    // screen being given a second focal point — check which tab renders it before widening this list.
    const leads = componentSources()
      .filter(({ body }) => body.includes('SURFACE.lead'))
      .map(({ name }) => name)
      .sort();
    expect(leads).toEqual([
      'FindingCard.vue',
      'NoteCard.vue',
      'QuestionCard.vue',
      'RightNowPanel.vue',
    ]);
  });
});
