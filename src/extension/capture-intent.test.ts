import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { captureWords, followUpWords, taskFromNoteWords } from './capture-intent.ts';
import { isContentFreePrompt, isNonUserPrompt } from '../tracker/db/messages.ts';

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
    expect(src).toContain('fileCapture(target.root, words, pasted)');
    expect(src).not.toMatch(/capture-message',\s*payload/);
  });
});

/**
 * A FOLLOW-UP SENT FROM AN ANSWERED NOTE (`followUpNote`, Answers tab).
 *
 * The same door and therefore the same hazard as above — but with a second demand on top of it:
 * the words have to carry the note they came from, or the triage lane gets "and what about the
 * second one?" with nothing to say what the first one was.
 */
describe('followUpNote -> capture-message words', () => {
  const note = { id: 'nk3p9x', ask: 'which models can read an image?', answer: 'Opus and Sonnet.' };

  it('leads with the words the user typed, so the filter keeps the capture', () => {
    const words = followUpWords('and what about opencode?', note);
    expect(words.startsWith('and what about opencode?')).toBe(true);
    // The two rules `capture-message` applies before it stores anything, run here for real.
    expect(isNonUserPrompt(words)).toBe(false);
    expect(isContentFreePrompt(words)).toBe(false);
  });

  it('carries the note the follow-up is about — its id, the ask and the answer', () => {
    const words = followUpWords('and what about opencode?', note);
    expect(words).toContain('note nk3p9x');
    expect(words).toContain('> which models can read an image?');
    expect(words).toContain('> Opus and Sonnet.');
  });

  it('quotes a multi-line answer line by line, so none of it reads as the new ask', () => {
    const words = followUpWords('why?', { ...note, answer: 'Opus can.\nSonnet can.' });
    expect(words).toContain('> Opus can.\n> Sonnet can.');
  });

  it('never produces JSON — that is exactly what the CLI drops', () => {
    const words = followUpWords('and what about opencode?', note);
    expect(words.startsWith('{')).toBe(false);
    expect(() => {
      JSON.parse(words);
    }).toThrow();
  });

  it('yields empty when nothing was typed, so context alone is never filed', () => {
    expect(followUpWords('   ', note)).toBe('');
    expect(followUpWords('', note)).toBe('');
  });

  /** Source-level, for the same reason as above: `index.ts` imports `vscode`. */
  it('is wired from the intent to the capture door, through the note read back', () => {
    const src = readFileSync(join(import.meta.dirname, 'index.ts'), 'utf8');
    expect(src).toContain("case 'followUpNote':");
    expect(src).toContain('followUpNote(msg.noteId, msg.ask)');
    // The note is read from the tracker, not taken off the webview's copy of it.
    expect(src).toContain('await findNoteById(await connectGuide(), noteId)');
    expect(src).toContain("runGuide(['capture-message', '-'], { stdin: words })");
  });

  it('is declared in the protocol the webview and host share', () => {
    const protocol = readFileSync(join(import.meta.dirname, '..', 'shared', 'protocol.ts'), 'utf8');
    expect(protocol).toContain("{ type: 'followUpNote'; noteId: string; ask: string }");
  });
});

/**
 * WORK FILED FROM AN ANSWERED NOTE (`createTaskFromNote`, Answers tab) — the other half of the
 * 2026-09-22 ask, and the same door again.
 *
 * What it must NOT share with a follow-up is the empty-ask rule: the note is the subject here, so
 * pressing the button with nothing typed still has to file something triage can read.
 */
describe('createTaskFromNote -> capture-message words', () => {
  const note = { id: 'nk3p9x', ask: 'which models can read an image?', answer: 'Opus and Sonnet.' };

  it('files with an EMPTY ask — the note is the subject, and the press is the instruction', () => {
    const words = taskFromNoteWords('', note);
    expect(words).not.toBe('');
    // The two rules `capture-message` applies before it stores anything, run here for real: an
    // empty box must not produce something the door then drops on the floor.
    expect(isNonUserPrompt(words)).toBe(false);
    expect(isContentFreePrompt(words)).toBe(false);
    expect(taskFromNoteWords('   ', note)).toBe(words);
  });

  it('says it is work to file, so triage writes a task instead of another answer', () => {
    expect(taskFromNoteWords('', note)).toContain('make a task out of this');
  });

  it('leads with the words the user typed when there are any', () => {
    const words = taskFromNoteWords('do the Sonnet half first', note);
    expect(words.startsWith('do the Sonnet half first')).toBe(true);
    expect(words).toContain('make a task out of this');
    expect(isNonUserPrompt(words)).toBe(false);
  });

  it('carries the note the task is grounded in — its id, the ask and the answer', () => {
    const words = taskFromNoteWords('do the Sonnet half first', note);
    expect(words).toContain('note nk3p9x');
    expect(words).toContain('> which models can read an image?');
    expect(words).toContain('> Opus and Sonnet.');
  });

  it('quotes a multi-line answer line by line, so none of it reads as the ask', () => {
    const words = taskFromNoteWords('', { ...note, answer: 'Opus can.\nSonnet can.' });
    expect(words).toContain('> Opus can.\n> Sonnet can.');
  });

  it('never produces JSON — that is exactly what the CLI drops', () => {
    const words = taskFromNoteWords('do the Sonnet half first', note);
    expect(words.startsWith('{')).toBe(false);
    expect(() => {
      JSON.parse(words);
    }).toThrow();
  });

  /** Source-level, for the same reason as above: `index.ts` imports `vscode`. */
  it('is wired from the intent to the capture door, through the note read back', () => {
    const src = readFileSync(join(import.meta.dirname, 'index.ts'), 'utf8');
    expect(src).toContain("case 'createTaskFromNote':");
    expect(src).toContain('taskFromNote(msg.noteId, msg.ask)');
    expect(src).toContain('taskFromNoteWords(ask, await answeredNote(noteId))');
    expect(src).toContain("runGuide(['capture-message', '-'], { stdin: words })");
  });

  it('files a MESSAGE for triage, never a task the webview wrote itself', () => {
    // The whole point of routing through `capture-message`: triage derives the title and the
    // acceptance criteria, exactly as it does for a task typed into the capture box.
    const src = readFileSync(join(import.meta.dirname, 'index.ts'), 'utf8');
    const body = src.slice(src.indexOf('async function taskFromNote('));
    expect(body.slice(0, body.indexOf('\n}'))).not.toContain("'step'");
  });

  it('is declared in the protocol the webview and host share', () => {
    const protocol = readFileSync(join(import.meta.dirname, '..', 'shared', 'protocol.ts'), 'utf8');
    expect(protocol).toContain("{ type: 'createTaskFromNote'; noteId: string; ask: string }");
  });
});
