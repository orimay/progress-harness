/**
 * A MESSAGE SENT FROM AN ANSWER CARD, read back apart.
 *
 * The host files a follow-up (or a task made from an answer) as ONE captured message: the user's
 * own words, then a line naming the note, then the note's ask and answer as blockquotes — see
 * `followUpWords` / `taskFromNoteWords` in `extension/capture-intent.ts`, which build it from the
 * lead lines below. Painted as one markdown blob, that read as a wall of quotes with the new
 * question on top and nothing saying what it replied to. USER, 2026-10-21 (msg:bxtzx6n2fc5ttfa03xx1):
 * _"I can not see the context where I asked this question. Was it a question to your answer? Or to
 * some other task? Were there attachments? I don't know!"_ The board splits it back out so the
 * note it replies to is shown as such, above the follow-up.
 */

/** Lead line of a follow-up question. `id` is the note's short id. */
export const followUpLead = (id: string): string =>
  `Following up on what you already answered me (note ${id}).`;

/** Lead line of a task made from an answer. */
export const taskFromNoteLead = (id: string): string =>
  `Please make a task out of this — the answer you already gave me leads to work (note ${id}).`;

export interface NoteFollowUp {
  /** `followUp` = a question back; `makeTask` = work the answer leads to. */
  kind: 'followUp' | 'makeTask';
  /** The answered note it replies to (`n` + 6 chars). */
  noteId: string;
  /** What the user typed. May be empty for `makeTask`. */
  words: string;
  /** The note's original question. */
  ask: string;
  /** The note's answer. */
  answer: string;
}

const LEAD =
  /^(?:Following up on what you already answered me|Please make a task out of this — the answer you already gave me leads to work) \(note (\S+)\)\.$/;

/** Strip one level of `> ` quoting off a block. */
const unquote = (lines: string[]): string =>
  lines.map(line => line.replace(/^> ?/, '')).join('\n').trim();

/** The parts of a follow-up message, or `null` for any message not built by the host's composer. */
export function parseNoteFollowUp(text: string): NoteFollowUp | null {
  const lines = text.split('\n');
  const at = lines.findIndex(line => LEAD.test(line));
  if (at < 0) return null;
  const noteId = LEAD.exec(lines[at])![1];
  const rest = lines.slice(at + 1);
  const asked = rest.indexOf('I asked:');
  const answered = rest.indexOf('You answered:');
  if (asked < 0 || answered < asked) return null;
  const quoteFrom = (from: number): string[] => {
    const out: string[] = [];
    for (const line of rest.slice(from)) {
      if (!line.startsWith('>')) break;
      out.push(line);
    }
    return out;
  };
  return {
    kind: lines[at].startsWith('Following') ? 'followUp' : 'makeTask',
    noteId,
    words: lines.slice(0, at).join('\n').trim(),
    ask: unquote(quoteFrom(asked + 1)),
    answer: unquote(quoteFrom(answered + 1)),
  };
}
