import { readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { autoGrow, isSubmitChord } from './textbox';

/**
 * ENTER IS FOR A NEW LINE.
 *
 * The user ruled it (question qhj90zq on task av16v05lkh9s53os690h): text boxes submit on
 * Ctrl+Enter, or Cmd+Enter on a Mac, and a bare Enter types a line. The capture box used to file
 * the task on a bare Enter, which cut a description off at its first paragraph break.
 */

const chord = (init: Partial<KeyboardEvent> & { key: string }) =>
  ({ ctrlKey: false, metaKey: false, altKey: false, shiftKey: false, ...init }) as KeyboardEvent;

describe('the submit chord', () => {
  it('fires on Ctrl+Enter', () => {
    expect(isSubmitChord(chord({ key: 'Enter', ctrlKey: true }))).toBe(true);
  });

  it('fires on Cmd+Enter, which is what a Mac keyboard offers', () => {
    expect(isSubmitChord(chord({ key: 'Enter', metaKey: true }))).toBe(true);
  });

  it('does NOT fire on a bare Enter — that is a new line', () => {
    expect(isSubmitChord(chord({ key: 'Enter' }))).toBe(false);
  });

  it('does not fire on Shift+Enter either, which also just opens a line', () => {
    expect(isSubmitChord(chord({ key: 'Enter', shiftKey: true }))).toBe(false);
  });

  it('ignores the chord on any other key', () => {
    expect(isSubmitChord(chord({ key: 'a', ctrlKey: true }))).toBe(false);
  });
});

/**
 * A BOX THAT WAS JUST SENT COMES BACK TO ONE LINE.
 *
 * User report, 2026-09-22: _"Added a note and got large empty space below menu"_. Every one of
 * these boxes empties the moment its words are sent while the button beside it swaps to a WIDER
 * busy label, so the box is measured while it is transiently narrower — and Chromium counts the
 * wrapped placeholder in an empty textarea's `scrollHeight`. The emptied note box was left at 71px
 * (300px panel) / 51px (380px) instead of 34px, and nothing ever measured it again.
 *
 * `autoGrow` reads five properties, so the element is stubbed rather than mounted — this suite's
 * convention. `scrollHeight` answers the way a real narrow box does: the placeholder's wrapped
 * height when the value is empty. `offsetHeight - clientHeight` is the border the box carries;
 * every box in this webview is `border-box` with a 1px border all round, so the default of 2 is
 * what a real one reports.
 */
const box = (value: string, scrollHeight: number, height = '', border = 2) =>
  ({
    value,
    scrollHeight,
    offsetHeight: border,
    clientHeight: 0,
    style: { height },
  }) as unknown as HTMLTextAreaElement;

describe('a text box that grows with what is typed', () => {
  /**
   * THE BORDER IS ADDED BACK. `height` is measured to the outside of the border under
   * `box-sizing: border-box` and `scrollHeight` stops at the padding, so a box set to a raw
   * `scrollHeight` comes up short by its two borders and scrolls that far. Measured in Chromium
   * over the built CSS, 2026-09-23: the capture box sat at clientHeight 250 / scrollHeight 252
   * and scrolled 2px, which is the whole of its remaining internal scroll.
   */
  it('fits itself to what is in it, borders included', () => {
    const el = box('four\nlines\nof\nnote', 90);
    autoGrow(el);
    expect(el.style.height).toBe('92px');
  });

  it('adds nothing for a box that has no border', () => {
    const el = box('four\nlines\nof\nnote', 90, '', 0);
    autoGrow(el);
    expect(el.style.height).toBe('90px');
  });

  it('gives an EMPTY box back to its own min-height instead of measuring it', () => {
    const el = box('', 71, '558px');
    autoGrow(el);
    expect(el.style.height).toBe('');
  });

  it('survives a box that is not on screen', () => {
    expect(() => {
      autoGrow(null);
    }).not.toThrow();
  });
});

/**
 * SOURCE-SHAPE GUARD: the Tasks-tab capture box never scrolls inside itself.
 *
 * User report, 2026-09-22: _"harness shouldn't have task input scrollable"_. It used to carry
 * `overflow-y-auto` and `max-height: 200px`, so a description longer than ~8 lines was read
 * through a 200px window. Both had to go — and `overflow-hidden` has to be written explicitly,
 * because a textarea's UA default overflow is already `auto`.
 */
describe('the Tasks-tab capture box', () => {
  const source = readFileSync(
    resolve(import.meta.dirname, 'components/TasksTab.vue'),
    'utf8',
  );

  it('declares no max-height, so it grows with what is typed', () => {
    expect(source).not.toMatch(/max-height/);
  });

  /** The slot's own class string, not the prose around it — the comment above it names
   *  `overflow-y-auto` on purpose, to say why the class had to become `overflow-hidden`.
   *
   *  Matched by SLOT NAME. It used to be found by the class string's opening words
   *  (`'flex-1 min-w-0 …'`), which stopped naming the capture box the moment the tab grew a second
   *  full-width field — the filter box at the head of the list opens the same way and sits earlier
   *  in the file, so the guard silently moved onto a control it was never written about. */
  const textareaClasses = source.match(/^\s*textarea:\s*\n\s*'(.*)',$/m)?.[1] ?? '';

  it('hides its own overflow rather than scrolling it', () => {
    expect(textareaClasses).toMatch(/\boverflow-hidden\b/);
    expect(textareaClasses).not.toMatch(/\boverflow-y-auto\b/);
  });
});

/**
 * SOURCE-SHAPE GUARD: no text box may go back to submitting on a bare Enter. `@keyup.enter` and
 * `@keydown.enter` are the two Vue shorthands that do exactly that.
 *
 * A single-line `<input>` is out of scope: it has no line for Enter to type, so Enter committing
 * it (the folder tab rename) cuts nothing off. Its tags are dropped before the scan.
 */
const SINGLE_LINE_INPUT = /<input\b(?:[^>"']|"[^"]*"|'[^']*')*>/g;

describe('no component submits on a bare Enter', () => {
  const dir = resolve(import.meta.dirname, 'components');
  for (const file of readdirSync(dir).filter(f => f.endsWith('.vue'))) {
    it(`${file} binds no bare-Enter submit handler`, () => {
      const source = readFileSync(resolve(dir, file), 'utf8').replace(SINGLE_LINE_INPUT, '');
      expect(source).not.toMatch(/@key(up|down)\.enter\b/);
    });
  }

  it('still sees an Enter bound on a text area', () => {
    const source = '<textarea @keydown.enter="send" /><input @keydown.enter="save" />';
    expect(source.replace(SINGLE_LINE_INPUT, '')).toMatch(/@key(up|down)\.enter\b/);
  });
});
