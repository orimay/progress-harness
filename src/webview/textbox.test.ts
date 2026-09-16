import { readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { isSubmitChord } from './textbox';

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
 * SOURCE-SHAPE GUARD: no text box may go back to submitting on a bare Enter. `@keyup.enter` and
 * `@keydown.enter` are the two Vue shorthands that do exactly that.
 */
describe('no component submits on a bare Enter', () => {
  const dir = resolve(import.meta.dirname, 'components');
  for (const file of readdirSync(dir).filter(f => f.endsWith('.vue'))) {
    it(`${file} binds no bare-Enter submit handler`, () => {
      const source = readFileSync(resolve(dir, file), 'utf8');
      expect(source).not.toMatch(/@key(up|down)\.enter\b/);
    });
  }
});
