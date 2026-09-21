import { readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * WCAG AA, PINNED AT THE PALETTE. The board once painted its muted text in `text-zinc-500` (57
 * call sites) and its faintest in `text-zinc-600` (19), and its primary buttons in `bg-emerald-600`
 * / `bg-sky-600` under near-white labels. Measured with axe-core against the built webview, that
 * was 75 colour-contrast violations across the five tabs — 4.02:1, 2.48:1, 3.32:1 where AA asks
 * 4.5:1 — i.e. the board's own author could not read his board.
 *
 * Those shades are gone and this file is why they stay gone: a single careless `text-zinc-500`
 * reintroduces the same defect, silently, because nothing else in the suite renders colour. The
 * ratios below were measured, not estimated — see `style.css` for the `zinc-450` rung that exists
 * precisely because the stock ramp has no AA-passing step between 400 and 500.
 */

const webview = resolve(import.meta.dirname);

const sources = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap(e => {
    const path = resolve(dir, e.name);
    if (e.isDirectory()) return e.name === 'preview' ? [] : sources(path);
    return e.isFile() && (e.name.endsWith('.vue') || e.name.endsWith('.ts')) && !e.name.endsWith('.test.ts')
      ? [path]
      : [];
  });

/** Every utility whose measured ratio on a board surface is below what WCAG AA asks of it. */
const BANNED: { klass: string; why: string }[] = [
  { klass: 'text-zinc-500', why: '4.12:1 on zinc-950, 3.84:1 on zinc-900 — AA asks 4.5:1' },
  { klass: 'text-zinc-600', why: '2.58:1 on zinc-950 — barely visible' },
  { klass: 'decoration-zinc-600', why: '2.58:1 — a strike-through carries meaning, AA asks 3:1' },
  { klass: 'bg-emerald-600', why: '3.32:1 under the board’s zinc-100 label — use emerald-800' },
  { klass: 'bg-emerald-500', why: '2.25:1 under a light label — only a dot fill, never a button' },
  { klass: 'bg-sky-600', why: '3.66:1 under the board’s zinc-100 label — use sky-800' },
  { klass: 'bg-sky-500', why: '2.46:1 under a light label — use sky-800/700' },
  { klass: 'bg-rose-600', why: '4.12:1 under the board’s zinc-100 label — use rose-800/700' },
];

describe('the webview palette cannot drop below WCAG AA', () => {
  it('uses no text colour that fails AA on the surfaces it is painted on', () => {
    const offenders: string[] = [];
    for (const file of sources(webview)) {
      const body = readFileSync(file, 'utf8');
      for (const { klass, why } of BANNED) {
        // A tint (`bg-sky-500/10`) is a different colour and always allowed; only the solid is banned.
        const solid = new RegExp(`${klass.replace(/[-/]/g, '\\$&')}(?![/\\w-])`);
        if (solid.test(body)) offenders.push(`${file.slice(webview.length + 1)}: ${klass} — ${why}`);
      }
    }
    expect(offenders, `sub-AA colour back in the webview:\n${offenders.join('\n')}`).toEqual([]);
  });

  it('draws every control that is only identifiable by its border at 3:1', () => {
    // WCAG 1.4.11, and the one class of failure axe cannot see — it ships no non-text-contrast
    // rule at all. These four are the controls whose fill is the surface behind them, so the
    // border IS the control: zinc-800 measured 1.79:1 against the zinc-950 page, zinc-500
    // measures 4.12:1. Cards and separators are decorative and deliberately left at zinc-800.
    const controls: [string, string][] = [
      ['components/HSelect.vue', 'border border-zinc-500 bg-zinc-950'],
      ['components/QuestionCard.vue', 'bg-zinc-950 border border-zinc-500'],
      ['components/TaskRow.vue', 'bg-zinc-950/60 border border-zinc-500'],
      ['components/TasksTab.vue', 'bg-zinc-900 border border-zinc-500'],
    ];
    for (const [file, classes] of controls)
      expect(readFileSync(resolve(webview, file), 'utf8'), `${file} lost its 3:1 control border`).toContain(classes);
  });

  it('declares the zinc-450 rung the muted tier depends on', () => {
    const css = readFileSync(resolve(webview, 'style.css'), 'utf8');
    // Without it every `text-zinc-450` in the components resolves to nothing and inherits, which
    // looks fine on a dark card and destroys the hierarchy the two muted tiers exist to carry.
    expect(css).toMatch(/@theme\s*\{[^}]*--color-zinc-450:\s*#8f8f99;/);
  });
});
