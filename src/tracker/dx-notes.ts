/**
 * A TASK'S CONTEXT NOTES — the `dx_notes` blob, READ.
 *
 * Split out of `step.ts`, which still owns the WRITE side (`enrich`, `correct-note`,
 * `supersede-note`), because the terminal stopped being the only reader: the board's task view
 * paints the same notes (see `BoardTask.notes`), and the extension host must not import the CLI's
 * page dispatcher to get at them. A second parser in the host was the alternative and is the
 * failure this file exists to prevent — the retirement marker is INLINE in the note's own text,
 * so a reader that has not been taught to join it prints a retired ruling as a live order
 * (ymfjmfk6nwmx6961tflm). One definition, every surface.
 */
import { createHash } from 'node:crypto';
import { activeRecipes } from './checkspace.ts';

/**
 * The `dx_notes` blob split back into the units `enrich` appends: newline-delimited blocks, in
 * append order (oldest first — every writer appends `${existing}\n${note}`, so the LAST block is
 * the LATEST). Blank lines dropped; nothing is reordered.
 */
export function noteBlocks(notes: string | undefined): string[] {
  return (notes ?? '').split('\n').filter(line => line.trim() !== '');
}

/**
 * A note's HANDLE — `dx` + 6 hex of a sha256 over the note's own text — printed beside the note
 * by every surface that prints notes, and the thing `correct-note` / `supersede-note` address.
 *
 * DERIVED from the text rather than minted and stored, for one measured reason: every note that
 * already exists predates any column a minted id could live in, and `DEFINE FIELD` does not
 * backfill (a computed VALUE runs only on write), so a stored handle would have left the entire
 * existing corpus — the mangled notes these pages exist to repair among them — unaddressable.
 *
 * Positions were the alternative, and are the wrong handle for exactly the reason they were wrong
 * for questions (c97k4hg9osglz8ao0rpk): a position points somewhere else the moment the list it
 * was read from is filtered or renumbered. A handle changes only when the note's TEXT changes,
 * which is precisely when it stopped being the note the caller was holding.
 */
export function noteHandle(text: string): string {
  return `dx${createHash('sha256').update(text).digest('hex').slice(0, 6)}`;
}

/**
 * The SHAPE `noteHandle` mints — `dx` + exactly 6 hex — and the only thing that tells a mistyped
 * handle from note TEXT in `supersede-note`'s `"to"`. Derived from the minter above, not guessed,
 * so the two cannot drift; matched case-insensitively so a hand-retyped `DX1A2B3C` is refused as
 * an unknown id rather than silently written as a new note.
 */
export const NOTE_HANDLE_SHAPE = /^dx[0-9a-f]{6}$/i;

/** A claim whose truth is a RUN's outcome: a count of passes/failures/errors/files, a slash-
 * separated baseline triple, or the bare "it is fixed now" phrasings. */
const NOTE_MEASUREMENT_ASSERTION =
  /\b\d+\s*(?:pass(?:ed|es)?|fail(?:ed|s|ing)?|errors?|warnings?|tests?|files?)\b|\b\d+\/\d+(?:\/\d+)?\b|\bno longer\b|\bdoes not (?:exist|reproduce)\b|\bnow (?:passes|green|clean|works)\b|\bis (?:green|clean)\b/i;

/** A way for the READER to re-take the measurement: a backticked command, or an explicit
 * instruction to re-measure. This is the half that makes a measuring note survive its own
 * expiry, so a note carrying it is never marked. */
function noteRemeasureRecipe(): RegExp {
  const tools = activeRecipes().cliTools.join('|');
  return new RegExp(
    '`[^`]*\\b(?:' + tools + ')\\b[^`]*`|\\bre-?measure\\b|\\bre-?run\\b|\\bgate on\\b|\\bverify (?:with|by)\\b',
    'i',
  );
}

/** Completion receipts — `Verified: `, `Criteria verified (`, `complete`'s indented
 * checked/result lines — are full of counts BY CONSTRUCTION and already read as a dated stamp.
 * Marking them would be the "fires on everything" failure in miniature: 6060 of 21535 blocks. */
const NOTE_RECEIPT_PREFIX =
  /^(?:Verified: |Criteria verified \(|Criteria proofs \(|Check: |check: |Constraints: |ACs self-reviewed|\s*(?:checked|result):)/;

/**
 * Does this note ASSERT A MEASUREMENT without saying how to re-take it — the one class of note
 * measured to go wrong on its own, with no edit and no commit needed to invalidate it?
 *
 * NOT a timestamp, and deliberately not one. Stamping each note with the commit it was true at
 * was the obvious branch (8yq7onwlefh99s3w5o7h) and it does not work here, for two measured
 * reasons.
 *
 * 1. The oracle does not discriminate. This package's HEAD moves on a MEDIAN 20-minute gap
 *    (median 1206s, p90 4469s across the last three days; 34 commits on 2026-09-05 alone), so
 *    "older than the newest commit" is true of essentially every note in the corpus — 21535
 *    blocks across 2333 tasks, 1798 of them carrying three or more. A marker that fires on
 *    everything distinguishes nothing.
 * 2. The oracle is wrong in the case that actually cost time. Note dxbabacd on
 *    tuldy6u6zp9ekn2kgwwx was measured AT HEAD and was already false at that same HEAD — its
 *    green full-suite run simply had not set GUIDE_ENGINE — so an as-of stamp would have
 *    rendered it FRESH. Same shape on g7fv8eyix8mw1f2bbtui, which carried three notes quoting
 *    three different `vp check` baselines against a fourth measured one: every one of them was
 *    true when written.
 *
 * What survived contact in all five recorded instances was the note that said HOW TO RE-MEASURE
 * instead of WHAT THE MEASUREMENT WAS. dxbabacd cost nothing because it ended "re-measure in
 * isolation before spending time on it"; the note that helped on g7fv8 said to gate on the count
 * not increasing rather than on the phrase. So the signal is taken from the note's own TEXT —
 * which also makes it apply UNIFORMLY to all 21535 blocks that already exist. `dx_notes` is a
 * single `option<string>` column, `DEFINE FIELD` does not backfill, and a stamp column would
 * have left the whole existing corpus looking freshly measured.
 *
 * Measured fire rate: 21.5% of the corpus (3332 of 15475 non-receipt blocks) — discriminating,
 * not a wash.
 */
export function noteMeasuredThen(text: string): boolean {
  if (NOTE_RECEIPT_PREFIX.test(text)) return false;
  return NOTE_MEASUREMENT_ASSERTION.test(text) && !noteRemeasureRecipe().test(text);
}

/** The phrasings of a note that has already done the checking and leaves the reader nothing but
 * the close: "do not investigate", "just close it", "first and only tool call", "do not read the
 * page". Measured on ix7bruuphc52lsdbp2gb, whose notes dx509f52, dx3f9427 and dx704e26 each carry
 * one — and whose dx052bb3, which orders checks first and a close only if they hold, carries none. */
const NOTE_JUST_CLOSE =
  /\bdo not investigate\b|\bnothing (?:left|more) to investigate\b|\bjust close (?:it|this|the task)\b|\bfirst and only tool call\b|\b(?:do )?not (?:to )?read the (?:task )?page\b/i;

/**
 * Does this note DECLARE THE WORK DONE, leaving only a bookkeeping close? Such a task cannot be
 * finished by another worker reading its page: four runs on ix7bruuphc52lsdbp2gb each read the page
 * the note forbade and died before closing, and the crash release served it again every reload.
 *
 * Takes the stored BLOCK, so a note retired with `RETIRED_MARK` is never read as a live ruling.
 */
export function noteDeclaresJustClose(block: string): boolean {
  if (RETIRED_MARK.test(block)) return false;
  return NOTE_JUST_CLOSE.test(parseNote(block).text);
}

/** The newest live note on a task that declares its work done — see `noteDeclaresJustClose`. */
export function justCloseNote(notes: string | undefined): ParsedNote | undefined {
  const block = noteBlocks(notes).reverse().find(noteDeclaresJustClose);
  return block === undefined ? undefined : parseNote(block);
}

/**
 * The stored marker that retires one note into another. It lives INLINE, at the head of the note
 * itself, so a surface that dumps `dx_notes` raw renders the retirement without having to know
 * this feature exists — the failure that made retirement necessary was a retired ruling being
 * printed as a live order (ymfjmfk6nwmx6961tflm), and an out-of-band flag would have re-created it
 * on every reader that had not been taught to join.
 */
export const RETIRED_MARK = /^\[RETIRED - superseded by (dx[0-9a-f]{6})\] /;

/**
 * WHO WROTE A NOTE AND WHEN — `[<author> <UTC minute>] `, right after any retirement marker.
 * INLINE for the reason `RETIRED_MARK` is: every reader of the blob joins it, none can miss it.
 * The author is the process-level caller (cli-env.ts `Caller`), never a payload field, so a note
 * cannot claim to be the user's. Measured on djlehjju7wyvhe0whb3i: four supervisor handoffs on one
 * task, none saying whose it was, read at equal weight with the user's. Notes written before the
 * stamp existed carry none, and read as author unknown.
 */
const STAMP = /^\[(agent|host|supervisor|user) (\d{4}-\d{2}-\d{2}T\d{2}:\d{2}Z)\] /;

export type NoteAuthor = 'agent' | 'host' | 'supervisor' | 'user';

/** Who is writing, and the UTC minute they write at. */
export function noteSigner(author: NoteAuthor, now = new Date()): { author: NoteAuthor; at: string } {
  return { author, at: `${now.toISOString().slice(0, 16)}Z` };
}

/** The stamp for a note `author` writes now. */
export function noteStamp(author: NoteAuthor, now = new Date()): string {
  const { at } = noteSigner(author, now);
  return `[${author} ${at}] `;
}

export interface ParsedNote {
  /** Content-derived handle of the note's TEXT — unchanged by retiring or stamping it. */
  id: string;
  /** The note without its retirement marker or stamp. */
  text: string;
  /** Handle of the note that governs instead, when this one is retired. */
  supersededBy?: string;
  /** Who wrote it, when it carries a stamp. */
  author?: NoteAuthor;
  /** When it was written (UTC minute), when it carries a stamp. */
  at?: string;
}

export function parseNote(block: string): ParsedNote {
  const mark = RETIRED_MARK.exec(block);
  const rest = mark ? block.slice(mark[0].length) : block;
  const stamp = STAMP.exec(rest);
  const text = (stamp ? rest.slice(stamp[0].length) : rest).replaceAll(NOTE_LINE_BREAK, '\n');
  return {
    id: noteHandle(text),
    text,
    ...(mark?.[1] ? { supersededBy: mark[1] } : {}),
    ...(stamp ? { author: stamp[1] as NoteAuthor, at: stamp[2] } : {}),
  };
}

/**
 * A line break INSIDE one note, as stored. `dx_notes` is newline-delimited, so a note written over
 * several lines was read back as several notes — the user's multi-line context showed up as a
 * numbered list of separate entries. U+2028 keeps the blob's delimiter and every existing block
 * as they are; `parseNote` turns it back into `\n`.
 */
const NOTE_LINE_BREAK = '\u2028';

/** A parsed note back into its `dx_notes` block — the inverse of `parseNote`. */
export function noteBlock(note: Omit<ParsedNote, 'id'>): string {
  const retired = note.supersededBy ? `[RETIRED - superseded by ${note.supersededBy}] ` : '';
  const stamp = note.author && note.at ? `[${note.author} ${note.at}] ` : '';
  return `${retired}${stamp}${note.text.replaceAll('\n', NOTE_LINE_BREAK)}`;
}

/** One note as every surface renders it: the parsed note plus the mark a reader must not have to
 *  derive for itself. */
export interface TaskNote extends ParsedNote {
  /** It states a measurement and names no way to re-take it — see `noteMeasuredThen`. */
  measuredThen: boolean;
}

/**
 * Every note on a task, oldest first (append order), each carrying the handle a caller quotes back
 * and both marks a reader needs: retired (do not act on it) and measured-then (it was true when it
 * was written and nothing here claims it still is).
 *
 * This is the ONE fold. `noteLines` prints these to a terminal and the board paints them, so the
 * two cannot show different sets, a different order, or a different verdict on the same note.
 */
export function taskNotes(notes: string | undefined): TaskNote[] {
  return noteBlocks(notes).map(block => {
    const note = parseNote(block);
    return { ...note, measuredThen: noteMeasuredThen(note.text) };
  });
}

/** The words a note is compared on: lower-cased runs of letters, digits and path punctuation, so
 *  `src/extension/harness.ts` is one word and a re-wording that keeps the path still matches. */
function noteWords(text: string): Set<string> {
  return new Set(text.toLowerCase().match(/[a-z0-9][a-z0-9_./-]*/g) ?? []);
}

/** Every measurement a note states, in the sense `noteMeasuredThen` uses: counts of passes,
 *  failures, errors or files, and `N/M` triples. */
function noteMeasurements(text: string): string[] {
  const all = new RegExp(NOTE_MEASUREMENT_ASSERTION.source, 'gi');
  return (text.match(all) ?? []).map(m => m.toLowerCase().replace(/\s+/g, ' '));
}

/** Below this many distinct words a note is too short to judge: "tests green" is covered by
 *  almost any task's notes by chance. */
const NEAR_IDENTICAL_MIN_WORDS = 12;
/** Share of a note's words the task's live notes must already hold for it to add nothing. */
const NEAR_IDENTICAL_COVERAGE = 0.95;

/**
 * Is `text` a RE-WORDING of what the task's notes already say — so appending it would only
 * lengthen the log? Returns the note it overlaps most, or undefined when it adds something.
 *
 * Measured on aaajausn95c0kcauaa2e: repeated releases left ~120 variants of one note ("Do not
 * touch … I re-verified criteria 1-4 myself …"), each worded differently, so the verbatim collapse
 * in `enrich` caught none. Pairwise similarity between them spread 0.08-0.88 and cannot separate
 * them; coverage by the union of the task's earlier notes can — most repeats scored 0.95 or more,
 * no other note of that length did. A new number alone does not count as news (the repeats kept
 * adding "across 40 prior runs"), but a new MEASUREMENT does: a pass/fail count the notes do not
 * already carry keeps the note.
 */
export function nearIdenticalNote(existing: string | undefined, text: string): TaskNote | undefined {
  // A retired SUPERVISOR note counts as said: `enrich` retires each handoff into the next one
  // automatically, so on a released task the earlier variants are all retired. Any other retired
  // note was retired by a ruling, and repeating it is a new, live note — as in `appendNote`.
  const live = taskNotes(existing).filter(n => !n.supersededBy || n.author === 'supervisor');
  const words = noteWords(text);
  if (live.length === 0 || words.size < NEAR_IDENTICAL_MIN_WORDS) return undefined;
  const known = new Set(live.flatMap(n => [...noteWords(n.text)]));
  const covered = [...words].filter(w => known.has(w)).length;
  if (covered / words.size < NEAR_IDENTICAL_COVERAGE) return undefined;
  const measured = new Set(live.flatMap(n => noteMeasurements(n.text)));
  if (noteMeasurements(text).some(m => !measured.has(m))) return undefined;
  const overlap = (n: TaskNote) => [...noteWords(n.text)].filter(w => words.has(w)).length;
  return live.reduce((best, n) => (overlap(n) > overlap(best) ? n : best));
}
