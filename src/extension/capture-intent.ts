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
