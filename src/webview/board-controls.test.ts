import { readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  acLabel,
  acTitle,
  effortGroupLabel,
  effortLevelLabel,
  effortLevelTitle,
  modelSelectLabel,
  modelSelectTitle,
  profileSelectLabel,
  profileSelectTitle,
} from './useBoard';

/**
 * NO CONTROL SHOWS ONLY ITS VALUE, AND NO GLYPH STANDS ALONE.
 *
 * The rendered audit that closed this task found the whole remaining gap in one shape: controls
 * whose face paints a VALUE. A dropdown reading “Claude Sonnet 4.5”, a button reading “high”, an
 * `☐` in front of an acceptance criterion — each is legible and none of them says what it is for,
 * or which of the two worker lanes it governs (the board paints the same picker twice).
 *
 * This file is the regression half of that, in two parts:
 *   1. the vocabulary, one entry at a time, so a name that stops naming the lane fails by name;
 *   2. a SOURCE-SHAPE walk of every `.vue` file, so a control added later without a name, or an
 *      icon added without being marked as decoration, fails on the next run.
 *
 * WHAT IT CANNOT DECIDE, said plainly: this is source, not paint. The rendered proof is a
 * playwright run against `dist/web/preview.html` enumerating the painted DOM element by element —
 * this file only keeps the shape from rotting between those runs.
 */

const LANES = ['task worker', 'triage worker'];

describe('a control that paints a value still names its purpose', () => {
  for (const lane of LANES) {
    it(`the model dropdown for the ${lane} names the lane, not just the model`, () => {
      const name = modelSelectLabel(lane);
      expect(name).toContain(lane);
      expect(name.toLowerCase()).toContain('model');
      const title = modelSelectTitle(lane);
      expect(title).toContain(lane);
      expect(title.length).toBeGreaterThan(40);
      // The runtime promise the sibling task landed: a change reaches the NEXT worker only.
      expect(title).toMatch(/next/i);
      expect(title).toMatch(/already running/i);
    });

    it(`the effort row for the ${lane} names the lane`, () => {
      expect(effortGroupLabel(lane)).toContain(lane);
      expect(effortGroupLabel(lane).toLowerCase()).toContain('effort');
    });

    for (const level of ['', 'low', 'high', 'max']) {
      it(`effort “${level || 'cli default'}” for the ${lane} says what pressing it does`, () => {
        const name = effortLevelLabel(lane, level);
        expect(name).toContain(lane);
        // A name has to be a verb phrase, not the level word on its own.
        expect(name.trim().toLowerCase()).not.toBe(level);
        expect(name.split(/\s+/).length).toBeGreaterThan(3);
        const title = effortLevelTitle(lane, level);
        expect(title).toContain(lane);
        if (level) {
          expect(title).toContain(`--effort ${level}`);
          expect(title).toContain(`--variant ${level}`);
        } else {
          expect(title).toMatch(/no effort flag/i);
        }
      });
    }
  }

  for (const role of ['triage worker', 'task worker', 'validate worker']) {
    it(`the account dropdown on a row of the ${role} chain names the lane`, () => {
      expect(profileSelectLabel(role)).toContain(role);
      const title = profileSelectTitle(role);
      expect(title).toContain(role);
      // A switched-off account is still pickable and is the least obvious option, so what it does
      // is spelled out rather than left to the pill on the row.
      expect(title).toMatch(/switched off/);
      expect(title).toMatch(/row below/);
    });
  }

  it('an acceptance criterion is numbered and the number is explained', () => {
    expect(acLabel(0)).toBe('AC 1');
    expect(acLabel(2)).toBe('AC 3');
    const title = acTitle(0, 3);
    expect(title).toContain('1 of 3');
    expect(title).toMatch(/own evidence/i);
    // It replaced a ☐ that read as a checkbox: nothing here may promise a click.
    expect(title).not.toMatch(/tick|check box|checkbox/i);
  });
});

// ---------------------------------------------------------------------------
// SOURCE-SHAPE WALK
// ---------------------------------------------------------------------------

const webviewDir = import.meta.dirname;
const componentsDir = resolve(webviewDir, 'components');
const files = [
  { name: 'App.vue', path: resolve(webviewDir, 'App.vue') },
  ...readdirSync(componentsDir)
    .filter(f => f.endsWith('.vue'))
    .map(f => ({ name: f, path: resolve(componentsDir, f) })),
];

/**
 * The `<template>` half of an SFC, with comments removed — the script half is full of prose that
 * would fake matches, and a comment is prose too: `<!-- A real <button>, not a div -->` in
 * TaskRow.vue was reported as an attribute-less button on this guard's first run.
 */
const templateOf = (src: string): string => {
  const at = src.indexOf('<template>');
  return at === -1 ? '' : src.slice(at).replace(/<!--[\s\S]*?-->/g, '');
};

/** Every `<tag …>…</tag>` of one name, as { attrs, inner } — these never nest in this tree. */
const elementsOf = (template: string, tag: string): { attrs: string; inner: string }[] => {
  const out: { attrs: string; inner: string }[] = [];
  const open = new RegExp(`<${tag}(\\s|>)`, 'g');
  let m: null | RegExpExecArray;
  while ((m = open.exec(template))) {
    // Walk to the end of the opening tag, respecting quoted attribute values.
    let i = m.index + tag.length + 1;
    let quote = '';
    for (; i < template.length; i++) {
      const c = template[i];
      if (quote) {
        if (c === quote) quote = '';
      } else if (c === '"' || c === "'") quote = c;
      else if (c === '>') break;
    }
    const attrs = template.slice(m.index, i);
    const selfClosing = template[i - 1] === '/';
    const close = selfClosing ? i : template.indexOf(`</${tag}>`, i);
    out.push({ attrs, inner: selfClosing ? '' : template.slice(i + 1, close === -1 ? i : close) });
  }
  return out;
};

const has = (attrs: string, name: string) =>
  new RegExp(`(^|\\s)(:|v-bind:)?${name}=`).test(attrs) ||
  // `v-bind="$attrs"` forwards whatever the caller wrote, and every caller is checked below.
  attrs.includes('v-bind="$attrs"');

/** Text a user can read inside a control: prose, an interpolation, or a slot. */
const readableText = (inner: string) =>
  inner
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<[^>]*>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

describe('every button and control in the panel carries a name and a purpose', () => {
  for (const file of files) {
    const template = templateOf(readFileSync(file.path, 'utf8'));

    it(`${file.name}: no button is painted without a name`, () => {
      const bare = elementsOf(template, 'button')
        .filter(b => !has(b.attrs, 'aria-label') && !readableText(b.inner))
        .map(b => b.attrs.slice(0, 120));
      expect(
        bare,
        `${file.name}: ${bare.length} button(s) with neither text nor aria-label`,
      ).toEqual([]);
    });

    it(`${file.name}: every button says what pressing it does`, () => {
      const unexplained = elementsOf(template, 'button')
        // A row INSIDE an open dropdown is exempt, and only that: its face is the value being
        // offered, and the purpose of choosing it comes from the listbox's own name, which the
        // `every dropdown is named by its caller` case below enforces. Everything else on the
        // page has to explain itself where it stands.
        .filter(b => !b.attrs.includes('role="option"'))
        .filter(b => !has(b.attrs, 'title') && !has(b.attrs, 'aria-label'))
        .map(b => b.attrs.slice(0, 120));
      expect(
        unexplained,
        `${file.name}: ${unexplained.length} button(s) with no title and no aria-label`,
      ).toEqual([]);
    });

    for (const tag of ['textarea', 'input', 'select']) {
      it(`${file.name}: every <${tag}> is labelled`, () => {
        const bare = elementsOf(template, tag)
          .filter(e => !has(e.attrs, 'aria-label') && !has(e.attrs, 'title'))
          .map(e => e.attrs.slice(0, 120));
        expect(bare, `${file.name}: unlabelled <${tag}>: ${bare.join(' | ')}`).toEqual([]);
      });
    }

    it(`${file.name}: every icon is either labelled or marked as decoration`, () => {
      // An unlabelled icon with no aria-hidden is exactly the shape an audit that skips textless
      // elements reports as green — the chevrons and dots this board was full of.
      const bare = elementsOf(template, 'svg')
        .filter(
          s =>
            !s.attrs.includes('aria-hidden') &&
            !has(s.attrs, 'aria-label') &&
            !has(s.attrs, 'title'),
        )
        .map(s => s.attrs.slice(0, 120));
      expect(bare, `${file.name}: ${bare.length} <svg> with no aria-hidden and no label`).toEqual(
        [],
      );
    });

    it(`${file.name}: every dropdown is named by its caller`, () => {
      // HSelect's face is the SELECTED VALUE. Without an aria-label from the caller the control
      // announces a model id and no word for what is being chosen — the whole AC3 finding.
      const bare = elementsOf(template, 'HSelect')
        .filter(s => !has(s.attrs, 'aria-label'))
        .map(s => s.attrs.replace(/\s+/g, ' ').slice(0, 120));
      expect(bare, `${file.name}: HSelect used with no aria-label: ${bare.join(' | ')}`).toEqual(
        [],
      );
    });

    it(`${file.name}: an open dropdown names itself`, () => {
      // The exemption above rests on this: the rows in an open list get their purpose from the
      // list's own name. A `role="listbox"` with no name would make that exemption a false green.
      const bare = [...template.matchAll(/<div\b[^>]*role="listbox"[^>]*>/g)]
        .map(m => m[0])
        .filter(t => !/aria-label=|aria-labelledby=/.test(t));
      expect(bare, `${file.name}: ${bare.length} unnamed listbox(es)`).toEqual([]);
    });

    it(`${file.name}: every chip/badge slot carries an explanation`, () => {
      // Companion to the pill/tag guard in board-labels.test.ts, for the slots named otherwise.
      const tags = [...template.matchAll(/<(\w+)\b[^>]*ui\.(chip|badge|acIndex|avatar)\([^>]*>/g)];
      const bare = tags
        .map(m => m[0])
        .filter(t => !/\btitle=|:title=|aria-label=|:aria-label=|aria-hidden="true"/.test(t));
      expect(bare, `${file.name}: ${bare.length} chip(s) with no explanation`).toEqual([]);
    });
  }
});

describe('the parser this guard depends on', () => {
  // A guard whose matcher silently stops matching is worse than no guard: these two cases fail
  // loudly if the scan above starts finding nothing.
  it('finds a button and its inner text', () => {
    const els = elementsOf(
      '<template><button class="a" title="t">Go</button></template>',
      'button',
    );
    expect(els).toHaveLength(1);
    expect(readableText(els[0].inner)).toBe('Go');
    expect(has(els[0].attrs, 'title')).toBe(true);
    expect(has(els[0].attrs, 'aria-label')).toBe(false);
  });

  it('is not fooled by a > inside an attribute value', () => {
    const els = elementsOf(
      "<template><button :title=\"a > b ? 'x' : 'y'\">Go</button></template>",
      'button',
    );
    expect(els).toHaveLength(1);
    expect(readableText(els[0].inner)).toBe('Go');
  });

  it('actually reaches this tree: the board paints buttons and dropdowns', () => {
    const all = files.flatMap(f => elementsOf(templateOf(readFileSync(f.path, 'utf8')), 'button'));
    expect(all.length).toBeGreaterThan(10);
    const selects = files.flatMap(f =>
      elementsOf(templateOf(readFileSync(f.path, 'utf8')), 'HSelect'),
    );
    expect(selects.length).toBeGreaterThan(1);
  });
});
