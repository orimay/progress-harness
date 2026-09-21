import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { captureWords } from './capture-intent.ts';

/**
 * The bug these pin: the Board panel's "createTask" intent filed NOTHING. The host handed
 * `capture-message` a `JSON.stringify({ask,verify,summary,confirm})` blob, the CLI's user-words
 * filter judged it not-user-words, and the run ended on "capture-message: skipped" with no message
 * ever queued — the panel's text box was a black hole. What must hold is that whatever reaches
 * `capture-message` reads as a person typing.
 */
describe('createTask -> capture-message words', () => {
  it('files the words the user typed, verbatim', () => {
    expect(captureWords({ ask: 'fix the header layout' })).toBe('fix the header layout');
  });

  it('never produces JSON — that is exactly what the CLI drops', () => {
    const words = captureWords({ ask: 'fix the header layout', verify: 'header stops wrapping' });
    expect(words.startsWith('{')).toBe(false);
    expect(words).not.toContain('"ask"');
    expect(() => {
      JSON.parse(words);
    }).toThrow();
  });

  it('spells "verify" out as a sentence rather than a field name', () => {
    expect(captureWords({ ask: 'fix the header', verify: 'header stops wrapping' })).toBe(
      'fix the header\nDone when: header stops wrapping',
    );
  });

  it('leaves the title out — triage derives it from the words', () => {
    expect(captureWords({ ask: 'fix the header', summary: 'Header wraps' })).toBe('fix the header');
  });

  it('yields empty for an intent with nothing to say, so the caller files nothing', () => {
    expect(captureWords({ ask: '   ' })).toBe('');
    expect(captureWords({ ask: '', verify: '  ' })).toBe('');
  });

  /**
   * Source-level guard (same shape as `agents.test.ts`): `index.ts` imports `vscode`, so the
   * intent handler cannot be loaded here. Reading the file keeps the regression pinned where it
   * happened — a future edit that hands `capture-message` a serialised payload again goes red.
   */
  it('the host passes composed words to capture-message, not a payload', () => {
    const src = readFileSync(join(import.meta.dirname, 'index.ts'), 'utf8');
    expect(src).toContain("runGuide(['capture-message', words])");
    expect(src).not.toMatch(/capture-message',\s*payload/);
  });
});
