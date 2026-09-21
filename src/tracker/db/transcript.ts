import type { Surreal } from 'surrealdb';
import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import type { MessageRecord } from './schema.ts';
import { ensureGuideDir } from './guide-dir.ts';
import {
  captureMessage,
  extractMessageContext,
  isContentFreePrompt,
  isNonUserPrompt,
  stripIdeNoise,
} from './messages.ts';
import {
  claimSessionState,
  readSessionState,
  SWEPT_KEY,
  writeSessionState,
} from './session-state.ts';
import { activeTask } from './tasks.ts';

/**
 * Structural capture, second channel: read the user's words straight out of the session
 * transcript.
 *
 * `UserPromptSubmit` (hooks/capture.sh) only fires when a prompt STARTS a turn. A message the
 * user types while an agent or subagent is already running never reaches it, so those messages
 * only ever landed in the tracker if the model happened to volunteer them — exactly the model
 * discipline capture-first exists to remove. The transcript is the runtime's own record of what
 * the user said, so sweeping it at every gate (PreToolUse / Stop / SubagentStop) closes the hole
 * regardless of WHY the prompt hook missed a message.
 *
 * The sweep deliberately reads ONLY the queued mid-turn interjection — the one thing
 * `UserPromptSubmit` structurally cannot see. Turn-opening prompts stay capture.sh's job: sweeping
 * those too would capture every ordinary message a SECOND time (the tracker counts a repeat as a
 * deliberate re-ask, so the duplicate is not silently absorbed), and would drag in the harness
 * text that also lives in `user` entries — the "This session is being continued" compaction
 * continuation, `[Request interrupted by user]`, tool results.
 *
 * Dedupe is by transcript entry uuid, never by text: the tracker treats repeated wording as a
 * deliberate re-ask ("count it in full"), so text-based dedupe would silently swallow a user
 * saying the same thing twice on purpose. The swept uuids live beside the tracker in `.guide/`.
 */

/** One entry found in a transcript: the entry's uuid (dedupe key), the words, and who said them
 * — `user` for a mid-turn interjection, `claude` for the assistant's own statement. `author` is
 * what every lifecycle gate in db/messages.ts keys off, so it is carried from the parse onward
 * rather than decided at the insert. */
export interface TranscriptPrompt {
  uuid: string;
  text: string;
  author: 'claude' | 'user';
}

/** Context the plugin injects into a synthetic turn — machinery, not the user's words. Mirrors
 * the same prefix skip capture.sh and the OpenCode plugin apply before capturing. */
const INJECTED_CONTEXT_PREFIX = '[progress-guide injected context';

interface TranscriptEntry {
  type?: string;
  uuid?: string;
  isMeta?: boolean;
  isSidechain?: boolean;
  isCompactSummary?: boolean;
  attachment?: {
    type?: string;
    commandMode?: string;
    prompt?: QueuedPrompt;
  };
  message?: {
    content?: (null | { type?: string; text?: null | string })[];
  };
}

/** The two shapes a queued prompt's words arrive in — see promptTexts. */
type QueuedPrompt = (null | { text?: null | string })[] | string;

/**
 * The words of a queued prompt, whichever of the two shapes the harness wrote it in: usually an
 * array of text blocks, but sometimes a BARE STRING (9 such entries, all `commandMode: 'prompt'`,
 * sit in this machine's transcripts — they carry cross-session messages). Mapping over the string
 * threw, and every sweep caller treats a throw as "nothing to sweep", so a single one of these
 * silently killed capture for the rest of that transcript.
 */
function promptTexts(prompt: QueuedPrompt | undefined): string[] {
  if (typeof prompt === 'string') return [prompt];
  return (prompt ?? []).map(block => block?.text ?? '');
}

/**
 * A message typed while the agent is already working is NOT a `user` entry: Claude Code queues it
 * and records it as `type: "attachment"` / `attachment.type: "queued_command"` with
 * `commandMode: "prompt"`, the words sitting in `attachment.prompt[].text`. That is precisely the
 * mid-turn interjection `UserPromptSubmit` never fires for, so it is the shape this sweep exists
 * for. Machinery blocks are dropped individually and IDE chatter is STRIPPED out of each block
 * (db/messages.ts stripIdeNoise) — otherwise an `<ide_opened_file>` block riding along would be
 * captured as part of the user's sentence, while dropping any block that merely CONTAINS one
 * would throw away the words the user typed in the same block.
 */
function interjectionText(entry: TranscriptEntry): string {
  const attachment = entry.attachment;
  if (attachment?.type !== 'queued_command' || attachment.commandMode !== 'prompt') return '';
  return promptTexts(attachment.prompt)
    .map(text => stripIdeNoise(text))
    .filter(text => text !== '' && !isNonUserPrompt(text))
    .join('\n');
}

/**
 * THE USEFULNESS RULE — what of the assistant's own output gets stored.
 *
 * The criterion is USEFULNESS, not completeness: store what the task or the process will actually
 * consume downstream — the decisions, findings and plans the agent states, plus the supporting
 * detail it states with them — and store nothing whose only merit is that it exists (the ruling on
 * question qfea75b: "we don't need store to just store, we store to make it useful ... whatever
 * the task/process will benefit from"). Two mechanical consequences, both calibrated against a
 * real session (transcript 11d9aea1, 3365 entries, 1142 of them assistant entries):
 *
 * 1. TEXT, never THINKING. A `text` block is what the agent SAID — its verdict, its plan, the
 *    finding it reports — which is the "if final thoughts are enough, it's great" half of the
 *    ruling. A `thinking` block is internal exploration, the "very noisy and large" channel the
 *    question named, and it is not even available: this runtime does not persist thinking text,
 *    so 312/312 thinking blocks in that session are EMPTY, as are 96/96 and 24/24 in the next two
 *    most recent transcripts (an older one still carries 44/82). Storing it would mostly store
 *    nothing, at length.
 * 2. A SUBSTANCE FLOOR, not a turn position. Turn-final vs mid-turn does NOT sort useful from
 *    noise: the median turn-final text in that session is 34 characters ("Next task worker
 *    running."), while the plan that opened the session sits mid-turn. Length does sort them —
 *    below 100 characters the measured content is status pings and acknowledgements, and the floor
 *    keeps 165 of 311 entries carrying 134360 of 140565 characters. It drops half the rows and 4%
 *    of the words.
 *
 * A floor is a bias, not a classifier: a long status line still gets through. That is the right
 * direction to err — these rows are excluded from every lifecycle gate (db/messages.ts), so a
 * stored non-decision costs one line in a listing, while a dropped finding costs the finding.
 */
const ASSISTANT_MIN_CHARS = 100;

/** What the assistant SAID in one entry: its `text` blocks joined, thinking and tool calls left
 * behind (see the usefulness rule above). */
function assistantText(entry: TranscriptEntry): string {
  return (entry.message?.content ?? [])
    .filter(block => block?.type === 'text')
    .map(block => (block?.text ?? '').trim())
    .filter(text => text !== '')
    .join('\n');
}

/**
 * Every mid-turn interjection AND every substantive assistant statement in a transcript, in file
 * order — the user's words marked `user`, the agent's own marked `claude` (which statements
 * qualify: the usefulness rule above). Skips, in order of how often they
 * appear: sidechain entries (a subagent's own conversation — the parent's briefing, not the user),
 * harness-authored entries (`isMeta`, compaction summaries), this plugin's own injected context,
 * and everything `isNonUserPrompt` already rejects for capture-message, so swept and hook-captured
 * messages obey ONE skip list. Unparseable lines are ignored — a half-written last line is normal
 * for a transcript being appended to right now.
 */
export function parseTranscriptPrompts(raw: string): TranscriptPrompt[] {
  const out: TranscriptPrompt[] = [];
  for (const line of raw.split('\n')) {
    if (line.trim() === '') continue;
    let entry: TranscriptEntry;
    try {
      entry = JSON.parse(line) as TranscriptEntry;
    } catch {
      continue;
    }
    if (entry.type !== 'attachment' && entry.type !== 'assistant') continue;
    if (entry.isSidechain === true || entry.isMeta === true || entry.isCompactSummary === true) {
      continue;
    }
    if (typeof entry.uuid !== 'string' || entry.uuid === '') continue;
    if (entry.type === 'assistant') {
      const said = assistantText(entry);
      if (said.length < ASSISTANT_MIN_CHARS) continue;
      out.push({ uuid: entry.uuid, text: said, author: 'claude' });
      continue;
    }
    const text = interjectionText(entry).trim();
    if (text === '') continue;
    if (text.startsWith(INJECTED_CONTEXT_PREFIX)) continue;
    if (isNonUserPrompt(text)) continue;
    // A turn that is only punctuation, or only a step payload typed into the chat, is zero work
    // by construction — see db/messages.ts isContentFreePrompt for why the rule is shape-based
    // and NOT length-based (a one-letter answer to a parked question must still get through).
    if (isContentFreePrompt(text)) continue;
    out.push({ uuid: entry.uuid, text, author: 'user' });
  }
  return out;
}

/**
 * Where the MAIN session transcript lives, remembered across processes.
 *
 * Only the harness's hooks are told the transcript path, and hooks do not fire inside a subagent:
 * a worker can run for an hour, and across every one of its tool calls not a single sweep happens
 * — measured, not assumed. So the worker itself has to sweep, and the only thing it reliably runs
 * is guide-cli. It has no way to learn the path on its own, so the parent's hooks write it down
 * here and every `step` reads it.
 *
 * A subagent's own conversation is a SEPARATE transcript file that no user message is ever written
 * to, so the path recorded is always the parent's — the one interjections land in.
 */
function mainTranscriptPath(root: string): string {
  return join(root, '.guide', 'main-transcript');
}

export function rememberTranscript(root: string, transcriptPath: string): void {
  try {
    ensureGuideDir(root);
    writeFileSync(mainTranscriptPath(root), transcriptPath);
  } catch {
    // Advisory: a sweep that cannot record its path still swept.
  }
}

/**
 * What the remembered pointer turned out to be: the one live case, and the three ways it is dead.
 *
 * `gone` and `stale` are both "the session that recorded this has ended" — kept apart because the
 * message a human reads is different (a deleted file is not a mystery, a file sitting there
 * unchanged for two days looks fine until you check its mtime).
 */
export const TranscriptPointer = {
  live: 'live',
  /** No pointer file, or an empty one — nothing has ever recorded a transcript here. */
  missing: 'missing',
  /** The pointer names a file that no longer exists. */
  gone: 'gone',
  /** The file is there but has not been written to for `TRANSCRIPT_STALE_MS`. */
  stale: 'stale',
} as const;
export type TranscriptPointer = (typeof TranscriptPointer)[keyof typeof TranscriptPointer];

export interface RememberedTranscript {
  /** The path the pointer names, even when it is dead — a warning has to be able to print it. */
  path: string;
  state: TranscriptPointer;
  /** How long ago the target was last written, or -1 when there is no target to have an age. */
  ageMs: number;
}

/**
 * How long a remembered transcript may go unwritten before a sweep calls it dead.
 *
 * NOT "since the current run started", which is what this wants to mean and cannot: guide-cli is a
 * fresh process per `step` and is handed no run-start stamp, while a healthy parent transcript is
 * appended at TURN boundaries that all precede the call — so "written since we started" would
 * condemn every working pointer.
 *
 * An age threshold costs nothing here because the sweep runs on EVERY `step`: a message the user
 * types is read within one step of being written, so nothing unswept is ever hours old. The only
 * thing a generous threshold can hide is a message typed into a session that then went silent for
 * two hours, and that message was already swept when it landed. Measured failure (2026-09-20): the
 * pointer was 2 DAYS stale, so this is not a close call in the case it exists for.
 */
export const TRANSCRIPT_STALE_MS = 2 * 60 * 60 * 1000;

/** The remembered main transcript and whether it is still being written to. */
export function inspectRememberedTranscript(
  root: string,
  now: number = Date.now(),
): RememberedTranscript {
  let path = '';
  try {
    path = readFileSync(mainTranscriptPath(root), 'utf8').trim();
  } catch {
    return { path: '', state: TranscriptPointer.missing, ageMs: -1 };
  }
  if (path === '') return { path: '', state: TranscriptPointer.missing, ageMs: -1 };
  if (!existsSync(path)) return { path, state: TranscriptPointer.gone, ageMs: -1 };
  let ageMs = 0;
  try {
    ageMs = Math.max(0, now - statSync(path).mtimeMs);
  } catch {
    return { path, state: TranscriptPointer.gone, ageMs: -1 };
  }
  return {
    path,
    state: ageMs >= TRANSCRIPT_STALE_MS ? TranscriptPointer.stale : TranscriptPointer.live,
    ageMs,
  };
}

/** `2d 9h`, `14m` — the age in a warning line, at the coarsest unit that still says something. */
function humanAge(ageMs: number): string {
  const minutes = Math.floor(ageMs / 60_000);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ${minutes % 60}m`;
  return `${Math.floor(hours / 24)}d ${hours % 24}h`;
}

/**
 * What a worker is told when the sweep has nothing live to read — '' when the pointer is healthy.
 *
 * The whole point of the task this came from: an empty sweep used to look EXACTLY like a session
 * where the user typed nothing, so every worker on 2026-09-18..20 reported "no messages" while
 * reading a file that had been dead since the 18th. The line has to name the path and the age,
 * because the only fix is a human noticing which pointer is wrong.
 */
export function deadTranscriptWarning(remembered: RememberedTranscript): string {
  if (remembered.state === TranscriptPointer.live) return '';
  const cause =
    remembered.state === TranscriptPointer.missing
      ? 'no `.guide/main-transcript` has ever been recorded'
      : remembered.state === TranscriptPointer.gone
        ? `\`.guide/main-transcript\` names \`${remembered.path}\`, which no longer exists`
        : `\`.guide/main-transcript\` names \`${remembered.path}\`, last written ${humanAge(remembered.ageMs)} ago`;
  return (
    `⚠ THE MID-RUN MESSAGE SWEEP HAS NO LIVE TRANSCRIPT TO READ — ${cause}. ` +
    'A message the user types while you work will NOT reach you through this channel, and an ' +
    'empty sweep here means "nothing was read", not "nothing was said". The pointer is only ' +
    'refreshed by an interactive session with the progress-guide plugin enabled; the Board ' +
    'capture path is unaffected and still delivers.'
  );
}

/**
 * The remembered main transcript, or '' when there is no LIVE one — a dead pointer reads as absent
 * so no caller sweeps a file that stopped being written days ago. Callers that want to SAY so use
 * `inspectRememberedTranscript` + `deadTranscriptWarning`.
 */
export function readRememberedTranscript(root: string): string {
  const remembered = inspectRememberedTranscript(root);
  return remembered.state === TranscriptPointer.live ? remembered.path : '';
}

/**
 * The dedupe set's scope: the transcript's basename, NOT a session id. Every other piece of
 * per-session state is keyed by session, but guide-cli is handed a transcript path and never a
 * session id — and keying by transcript is the behaviour we want anyway, because a resumed or
 * forked session that keeps its own transcript keeps its own set.
 */
export function sweptScope(transcriptPath: string): string {
  return basename(transcriptPath).replace(/\.jsonl$/, '');
}

/** Uuids already captured from this transcript. Unreadable state = nothing swept yet:
 * re-capturing beats losing the user's words. */
export async function readSwept(db: Surreal, transcriptPath: string): Promise<Set<string>> {
  try {
    const raw = await readSessionState(db, sweptScope(transcriptPath), SWEPT_KEY);
    if (raw === '') return new Set();
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return new Set();
    return new Set(parsed.filter((u): u is string => typeof u === 'string'));
  } catch {
    return new Set();
  }
}

export async function writeSwept(
  db: Surreal,
  transcriptPath: string,
  uuids: Set<string>,
): Promise<void> {
  await writeSessionState(db, sweptScope(transcriptPath), SWEPT_KEY, JSON.stringify([...uuids]));
}

/**
 * The per-entry claim key, beside the swept SET in the same scope: `swept:<uuid>`.
 *
 * The set stays the cheap filter (one row read, whatever the transcript's size); this is the
 * atomic one, taken immediately before the insert. They answer different questions and both are
 * needed — the set says "this transcript has been swept past here", the claim says "THIS entry is
 * mine to capture, right now".
 */
function claimKey(uuid: string): string {
  return `${SWEPT_KEY}:${uuid}`;
}

/**
 * Claim one transcript entry for capture: `true` exactly once per (transcript, uuid), to the
 * caller that will write the message row.
 *
 * The set alone cannot do this. `planSweep` reads it, `captureSweptPrompts` inserts, and only
 * then is the set written back, so two lanes planning inside that window both see the entry as
 * unswept and both insert it. That is not a hypothesis: on 2026-09-15 the single
 * `queued_command` entry 89b26c54 ("why do you go for gpg? It's only for core project") became
 * message rows nm2qa11a20f7bz2lbpbj and 1w4yd1i7k6fdai49f7c0, 16 seconds apart, and each was
 * triaged in full — the second copy put criteria 3 and 4 on task l4v3ngx5jx13ugcqc163 as verbatim
 * duplicates of 1 and 2. A full-history scan of the same store found 57 such adjacent pairs.
 *
 * Keyed on the transcript ENTRY, never on the text: the tracker counts a repeat as a deliberate
 * re-ask, so two entries saying the same thing are two messages and both are kept. What is
 * refused here is one entry being stored twice.
 */
async function claimPrompt(db: Surreal, transcriptPath: string, uuid: string): Promise<boolean> {
  return await claimSessionState(db, sweptScope(transcriptPath), claimKey(uuid));
}

export interface SweepPlan {
  /** Prompts to capture now. */
  prompts: TranscriptPrompt[];
  /** Uuids to persist as swept once capture succeeds. */
  swept: Set<string>;
}

/**
 * Every interjection in the transcript, before the dedupe set has been consulted. Split out from
 * `planSweep` because the set now lives in the tracker: a caller that finds NO interjections at
 * all here can answer "nothing to sweep" without opening a connection, which is what keeps the
 * `sweep-transcript` the Stop gate runs on every turn as cheap as it was when the set was a file.
 */
export function transcriptPrompts(transcriptPath: string): TranscriptPrompt[] {
  if (!existsSync(transcriptPath)) return [];
  return parseTranscriptPrompts(readFileSync(transcriptPath, 'utf8'));
}

/**
 * What a sweep of `transcriptPath` should do. Missing file = nothing (a runtime that passes no
 * transcript, or a path that has since rotated).
 *
 * The FIRST sweep of a transcript captures like every other sweep. An earlier version took a
 * baseline instead — adopting everything already in the file as "submitted the ordinary way, so
 * `UserPromptSubmit` already has it" — which is false for exactly the entries this parser
 * returns: it reads ONLY queued mid-turn interjections, the one shape the prompt hook
 * structurally never fires for. Baselining therefore swallowed the first interjection of every
 * session, the very message the sweep exists to rescue. Duplicating an already-handled
 * interjection costs one triage read; losing one costs the user's words.
 *
 * The assistant's OWN entries are the one exception, and for the exact reason baselining is wrong
 * for interjections: an interjection may be an unanswered ask, so losing one loses the user's
 * words, while a statement the agent already made is the agent's own record and nothing is waiting
 * on it. A transcript that has never had a thought swept is therefore adopted whole — measured, the
 * live session's back-history was 165 qualifying statements, and ingesting them in one burst would
 * have buried the message list under back-history at the moment the feature shipped, which is the
 * opposite of the usefulness this exists for. From the next sweep on they are captured as they
 * happen, because the baseline sweep records their uuids as swept.
 */
export async function planSweep(db: Surreal, transcriptPath: string): Promise<SweepPlan> {
  const all = transcriptPrompts(transcriptPath);
  if (all.length === 0) return { prompts: [], swept: new Set() };
  const swept = await readSwept(db, transcriptPath);
  const thoughtsSweptBefore = all.some(p => p.author === 'claude' && swept.has(p.uuid));
  const prompts = all.filter(
    p => !swept.has(p.uuid) && (p.author === 'user' || thoughtsSweptBefore),
  );
  return { prompts, swept: new Set(all.map(p => p.uuid)) };
}

/**
 * Persists a sweep's prompts as messages, each with the author the parse gave it, and records the
 * whole file as swept.
 *
 * Returns ONLY the USER messages, because the return value is what the caller ANNOUNCES ("the user
 * sent a message while you were working") and what `sweep-transcript --json` reports as `captured`
 * — a number the hooks read as "a fresh interjection arrived, reset the continue budget". The
 * agent's own statements are neither: announcing them would tell the agent the user said what the
 * agent itself just said, and counting them would make every single turn look like an interjection
 * and keep the Stop gate's budget resetting forever. They are stored, silently, for the reader who
 * comes later.
 */
export async function captureSweptPrompts(
  db: Surreal,
  transcriptPath: string,
  plan: SweepPlan,
): Promise<MessageRecord[]> {
  const active = await activeTask(db);
  const captured: MessageRecord[] = [];
  for (const prompt of plan.prompts) {
    const { text, context } = extractMessageContext(prompt.text);
    if (text === '') continue;
    // The swept-uuid set stops the SAME transcript entry being ingested twice; a user who pastes
    // the same log again arrives as a fresh uuid and IS a fresh queue item, by the 2026-09-20
    // ruling that every message is real work (see `captureMessage`).
    // The claim, not the plan, is what decides: another lane sweeping the same transcript may have
    // taken this entry since the plan was made (see `claimPrompt`). A lost claim is not an error —
    // the entry IS captured, by the lane that won.
    if (!(await claimPrompt(db, transcriptPath, prompt.uuid))) continue;
    const message = await captureMessage(db, text, context, prompt.author, active?.id);
    // Only the user's words are ANNOUNCED: a Claude-authored row is never triage work — every
    // queue reader in db/messages.ts filters `author != 'claude'` — so announcing one would reset
    // the Stop gate's continue budget for something nobody is waiting on.
    if (prompt.author === 'user') captured.push(message);
  }
  await writeSwept(db, transcriptPath, plan.swept);
  return captured;
}
