/**
 * Turn the board's `createTask` intent into the argument `guide capture-message` actually takes,
 * kept out of `index.ts` so it can be tested without `vscode`.
 *
 * WHY THIS EXISTS: `capture-message` takes PLAIN USER WORDS — it runs the same non-user-prompt
 * filter the transcript sweep uses, and anything that does not read as a person typing is dropped
 * with `capture-message: skipped`. The host used to hand it `JSON.stringify({ask,verify,summary,
 * confirm})`, which that filter judged content-free, so every task typed into the Board panel was
 * silently thrown away (observed 2026-09-15: two createTask intents, zero messages queued, host log
 * stuck on "no unprocessed messages"). The words go in verbatim instead; the tracker's triage lane
 * is what turns them into a task, which is also where the title and the acceptance criteria are
 * derived — so `summary` (a title) is NOT part of the words. `verify` is, spelled out as the
 * plain sentence a person would type, because it is a claim about the finished state.
 */

/** The subset of the `createTask` webview intent this composes from. */
export interface CaptureIntent {
  ask: string;
  verify?: string;
  summary?: string;
}

/**
 * The message `capture-message` just filed, read off its own receipt line
 * (`capture-message: msg:<id> captured (…)`). The host needs it to hang the pasted images on the
 * message the words went into — there is no other handle: `runGuide` gives back stdout, and
 * looking up "the latest message" instead would race any other lane capturing at the same moment.
 *
 * `null` when the line is absent, which is what a SKIPPED capture looks like (`capture-message:
 * skipped — not user words`). The caller must then store nothing: attachments belong to a message,
 * and there is no message.
 */
export function capturedMessageId(stdout: string): null | string {
  const m = /^capture-message: msg:([a-z0-9]+) captured\b/m.exec(stdout);
  return m?.[1] ?? null;
}

/**
 * The message text to file, or `''` when the intent carries nothing to say (the caller files
 * nothing rather than letting `capture-message` print its usage line).
 */
export function captureWords(msg: CaptureIntent): string {
  // Each part is trimmed BEFORE the label goes on: a whitespace-only `verify` must drop out
  // entirely, not leave a bare "Done when:" the triage lane would have to read past.
  const ask = (msg.ask ?? '').trim();
  const verify = (msg.verify ?? '').trim();
  return [ask, verify === '' ? '' : `Done when: ${verify}`].filter(line => line !== '').join('\n');
}

/** The answered note a capture is being sent from, as the host read it back out of the tracker. */
export interface AnsweredNote {
  /** The `claude_note` short id (`n` + 6 chars) — printed in the words so the new message names it. */
  id: string;
  /** What the user originally asked. */
  ask: string;
  /** Claude's answer to it. */
  answer: string;
}

/**
 * ONE MORE TURN ON AN ANSWERED NOTE, as words `capture-message` will keep.
 *
 * THE USER'S OWN WORDS COME FIRST, and that ordering is load-bearing twice over. `isNonUserPrompt`
 * (`tracker/db/messages.ts`) prefix-matches the machinery it drops, so whatever leads the text is
 * what decides whether the capture survives at all — and a reader opening the triage queue wants
 * the new question, not a recap of the old one, on the first line.
 *
 * The note's context follows, as quoted prose rather than fields: the triage lane reads this as a
 * person writing, and `Done when:` in `captureWords` sets the same precedent. Without it the
 * message says "and what about the second one?" with nothing to say what the first one was —
 * triage would have to answer a question it cannot see the subject of.
 *
 * Returns `''` when the user typed nothing, so the caller files nothing at all: context with no
 * question in front of it is a recap addressed to no one.
 */
export function followUpWords(ask: string, note: AnsweredNote): string {
  const words = ask.trim();
  if (words === '') return '';
  return [
    words,
    '',
    `Following up on what you already answered me (note ${note.id}).`,
    '',
    'I asked:',
    quoted(note.ask),
    '',
    'You answered:',
    quoted(note.answer),
  ].join('\n');
}

/**
 * THE ANSWER LEADS TO WORK, as words `capture-message` will keep — the other thing a reader can do
 * with a note, and the other half of the same ask `followUpWords` serves (user, 2026-09-22:
 * _"...or trigger a task from there, if LLM sees my response leads to it"_).
 *
 * The SAME door as a follow-up, because triage is what turns words into a task and there is no
 * other way in. What differs is what the words SAY: a follow-up reads as a question, so triage
 * answers it with another note; this one says outright that it is work to file, and the note's
 * ask/answer below it are the grounding whoever picks the task up will read.
 *
 * `ask` IS OPTIONAL HERE, and that is the one place this parts company with `followUpWords`, which
 * returns `''` on an empty ask. Pressing the button IS the instruction — the reader has an answer
 * in front of them that plainly implies work, and making them retype why is the retyping this
 * whole control exists to remove. Their words still lead when they have any: `isNonUserPrompt`
 * prefix-matches, and a reader opening triage wants the framing before the transcript.
 */
export function taskFromNoteWords(ask: string, note: AnsweredNote): string {
  const words = ask.trim();
  return [
    ...(words === '' ? [] : [words, '']),
    `Please make a task out of this — the answer you already gave me leads to work (note ${note.id}).`,
    '',
    'I asked:',
    quoted(note.ask),
    '',
    'You answered:',
    quoted(note.answer),
  ].join('\n');
}

/** Markdown blockquote — the note's own text, marked as quoted so it cannot be read as the ask. */
function quoted(text: string): string {
  return text
    .trim()
    .split('\n')
    .map(line => `> ${line}`)
    .join('\n');
}
