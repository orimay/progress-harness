import type { UnaddressedMessage } from './db/messages.ts';
import type { MessageRecord, TaskRecord } from './db/schema.ts';
import type { TaskCounts } from './db/tasks.ts';
import { dateOf, isUnresolved, msOf, shortId } from './db/schema.ts';

/**
 * Pure display renderers (the compact task list, the breadcrumb context box, and the status
 * header). No I/O, no DB — callers (`step.ts`'s pages, and `index.ts`'s `next`/`status`
 * subcommands) fetch records and assemble ancestor chains; these functions only turn data into
 * strings.
 */

const MAX_COMPACT_ROWS = 50;
const TEXT_TRUNCATE_LEN = 120;
/** Box width used by `breadcrumb` — matches the spec's illustration verbatim, fixed regardless
 * of content length (the spec box is not described as auto-sizing to the longest line). */
const BREADCRUMB_BORDER = '─'.repeat(49);

/** Display id = the record id's short suffix (RecordId.id part, per spec "Display shows the
 * short suffix" — full `task:xxxxx` form is never shown to the user). Shared across every
 * action/exit-sequence module that renders a record id — do not re-declare a local copy. Defined
 * in `db/schema.ts` because `db/` cannot import this module (cycle) and needs the same narrowing;
 * re-exported here so the many existing `from './display.ts'` importers are unaffected. */
export { shortId } from './db/schema.ts';

function truncate(text: string, max = TEXT_TRUNCATE_LEN): string {
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

/**
 * State marker prefix for a compact-list row (empty string for plain `open` — the spec's own
 * example renders open rows with no bracket at all). Blockedness is DERIVED and checked BEFORE
 * the `state` field: a task with non-empty `blocked_by` always shows `[-|id1,id2]` regardless of
 * its stored state (mirrors the legacy `[-|ids]` marker convention in db/schema.ts's migration
 * notes). `archived` is checked first since it's a terminal display state that supersedes both.
 */
function stateMarker(task: TaskRecord): string {
  if (task.state === 'archived') return `[archived|${task.archive_counter ?? 0}] `;

  const blockedBy = task.blocked_by ?? [];
  if (blockedBy.length > 0) return `[blocked-by|${blockedBy.map(shortId).join(',')}] `;

  switch (task.state) {
    case 'done':
      return '[done] ';
    case 'feedback':
      return '[feedback] ';
    case 'in_progress':
      return '[in-progress] ';
    default:
      return '';
  }
}

/**
 * Renders a task's embedded questions block (`work`/`start`/`complete`/`answer` pages) — FOUR
 * markers, one per way a question can stand:
 *   `[?]` open — nobody has resolved it;
 *   `[✓]` answered — `<ask> → answer: <text>`, and that text is the USER's words;
 *   `[=]` settled — resolved by a worker on recorded evidence, rendered on its own lines with the
 *         label "settled on evidence (NOT the user's words)" and the evidence that determined it.
 *   `[✗]` answered, then RETRACTED — the user's words are still printed verbatim (they are never
 *         rewritten), but the marker, the parenthesis on the answer itself and the two lines under
 *         it say so AT the answer, so the stale wording cannot be read as current. The retraction
 *         always names what replaces it (see `TaskQuestion.answer_retracted_to`).
 *
 * The third marker is the point, not decoration. A settlement clears the park exactly as an answer
 * does (`isUnresolved`), so without its own rendering it fell into the answered branch and printed
 * `→ answer: undefined` — an agent's conclusion dressed as the user's reply. The label and the
 * named evidence make the distinction unmissable at every surface that shows a question.
 *
 * A revised question also carries its ORIGINAL wording (`revisions[0]`) on a trailing line, so a
 * corrected ask can never quietly erase the one it replaced.
 *
 * The `<id>` is `TaskQuestion.id` — the selector the `answer` page accepts, and the only stable
 * way to name a question (positions shift against the filtered lists the user actually reads).
 * Empty string when the task has no questions — callers omit the block entirely.
 *
 * `compact` (the `start` page): resolved questions print ONE line each — id, summary, the answer
 * clamped — plus one footer line naming `show` for the full text. A start page printing every
 * answered body in full was 75KB for a task with 11 questions, re-read every turn
 * (task dy1azeli5eu79dvz05cu). Open questions still print in full: they are what needs acting on.
 *
 * TASK -> QUESTION NAVIGATION. Listing the ids was only half of it: an entry gave you an id and
 * prose but no call to act on THAT one. Every UNRESOLVED entry now carries its own ready-to-send
 * step JSON for the two ways out (answer / settle), already addressed by this question's id and
 * this task's short-id, plus one block-level `move_to` line for the rare mis-parked case. Resolved
 * entries — answered, settled, and answered-then-retracted (a retraction leaves `q.answer` set, so
 * `isUnresolved` is false) — render exactly as before: there is nothing left to act on there.
 */
export function questionsBlock(task: TaskRecord, options: { compact?: boolean } = {}): string {
  const questions = task.questions ?? [];
  if (questions.length === 0) return '';
  const sid = shortId(task.id);
  const lines = [`Questions: ${questions.length}`];
  const oneLine = (text: string): string => truncate(text.replace(/\s+/g, ' ').trim());
  for (const q of questions) {
    if (options.compact && !isUnresolved(q)) {
      const what = oneLine(q.summary ?? q.ask);
      if (q.settled)
        lines.push(
          `  [=] ${q.id}: ${what} → settled on evidence (NOT user's words): ${oneLine(q.settled)}`,
        );
      else if (q.answer_retracted_to)
        lines.push(
          `  [✗] ${q.id}: ${what} → answer RETRACTED, do not act on it; replaced by: ${oneLine(q.answer_retracted_to)}`,
        );
      else lines.push(`  [✓] ${q.id}: ${what} → answer: ${oneLine(q.answer ?? '')}`);
      continue;
    }
    if (q.settled) {
      lines.push(`  [=] ${q.id}: ${q.ask}`);
      lines.push(`      settled on evidence (NOT user's words): ${q.settled}`);
      lines.push(`      determined by: ${q.settled_by ?? '(unrecorded)'}`);
    } else if (q.answer_retracted_to) {
      // Inline, never a trailing footnote and never only a note further up the page: the wrong
      // wording and its retraction are read as one unit or the retraction does not work.
      lines.push(`  [✗] ${q.id}: ${q.ask} → answer (RETRACTED — do not act on it): ${q.answer}`);
      lines.push(`      ANSWER RETRACTED — replaced by: ${q.answer_retracted_to}`);
      lines.push(`      retracted on: ${q.answer_retracted_by ?? '(unrecorded)'}`);
    } else if (!isUnresolved(q)) {
      lines.push(`  [✓] ${q.id}: ${q.ask} → answer: ${q.answer}`);
    } else {
      lines.push(`  [?] ${q.id}: ${q.ask}${q.verify ? `  (verify: ${q.verify})` : ''}`);
    }
    const revisions = q.revisions ?? [];
    if (revisions.length > 0) {
      lines.push(`      revised ${revisions.length}×, originally: "${revisions[0].ask}"`);
    }
    if (isUnresolved(q)) {
      // The two ways OUT, addressed by THIS question's id and THIS task's short-id, so acting on
      // question #2 of 3 is copy-paste and never hand-assembly. Same two routes, same placeholders
      // as `step.ts`'s parked refusal — one wording for "how a question resolves", not two.
      lines.push(
        `      answer (USER's words): {"page":"answer","task":"${sid}","question":"${q.id}","answer":"<their words>"}`,
      );
      lines.push(
        `      settle (evidence already determines it): {"page":"question","task":"${sid}","question":"${q.id}","settled":"<what evidence determines>","evidence":"<what determined it>"}`,
      );
    }
  }
  // Move is the rare third route, so it is ONE footer line rather than a third line under every
  // entry — the per-entry calls must not drown the asks they belong to.
  if (questions.some(isUnresolved)) {
    lines.push(
      `  Wrong task for one of them? {"page":"question","task":"${sid}","question":"<id above>","move_to":"<the task it is really about>"}.`,
    );
  }
  if (options.compact && !questions.every(isUnresolved)) {
    lines.push(
      `  Resolved ones clamped to one line — full ask and answer: {"page":"show","task":"${sid}"}.`,
    );
  }
  return lines.join('\n');
}

/** Root tasks share a synthetic grouping key distinct from any real record id string. */
const ROOT_KEY = '__root__';

function parentKey(task: TaskRecord): string {
  return task.parent ? task.parent.toString() : ROOT_KEY;
}

/** Deterministic sibling order: `sort_order` ascending, tie-broken by id (mirrors db/tasks.ts's
 * `sortSiblings`, minus the `created_at` tie-break — display fixtures don't need it). */
function sortSiblings(tasks: TaskRecord[]): TaskRecord[] {
  return [...tasks].sort((a, b) => {
    if (a.sort_order !== b.sort_order) return a.sort_order - b.sort_order;
    return a.id.toString().localeCompare(b.id.toString());
  });
}

function groupByParent(tasks: TaskRecord[]): Map<string, TaskRecord[]> {
  const map = new Map<string, TaskRecord[]>();
  for (const task of tasks) {
    const key = parentKey(task);
    const list = map.get(key);
    if (list) list.push(task);
    else map.set(key, [task]);
  }
  return map;
}

function formatBody(task: TaskRecord): string {
  const text = truncate(task.title);
  // Legacy tasks imported without summary/tags: raw title shown, no ` | summary | tags` tail.
  if (!task.summary) return `${stateMarker(task)}${text}`;
  return `${stateMarker(task)}${text} | ${task.summary} | ${task.tags.join(',')}`;
}

function formatRow(position: string, task: TaskRecord): string {
  return `  ${position.padStart(3, ' ')}  ${shortId(task.id)}  ${formatBody(task)}`;
}

export interface CompactListOptions {
  /** Display ids (short suffix) of tasks captured this session — shown first, unnumbered,
   * labeled "NEW", in the given (capture) order. */
  sessionNew?: string[];
  showArchived?: boolean;
  showDone?: boolean;
}

/**
 * Renders the compact task list (spec "Compact list format rules"). `tasks` should be
 * the full relevant set (not pre-filtered) — indent depth is computed against the WHOLE tree so
 * a visible task's nesting is correct even when an ancestor itself is hidden by the done/archived
 * filters (matches the spec's own example, where a depth-2 leaf is shown without its parents).
 *
 * Numbering is a single flat sequence assigned during a pre-order, parent-then-children DFS over
 * ALL root tasks in `sort_order` — "numbered sequentially in file order as a flat list". Session
 * NEW items are pulled out of that pass entirely: shown first, unnumbered, labeled "NEW".
 *
 * Caps at 50 rendered rows total (NEW + numbered), appending "… and N more" — spec's "Large DB
 * (200+)" edge case.
 */
interface DfsEntry {
  task: TaskRecord;
  depth: number;
}

/** Pre-order, parent-then-children DFS over ALL root tasks (`sort_order` ascending), every task
 * included regardless of state — the shared traversal underlying both `compactOrder`'s numbering
 * pass and `compactList`'s depth lookups + archived group (depth is computed against the WHOLE
 * tree so nesting stays correct even when an ancestor itself is hidden by a filter). */
function dfsPreOrder(tasks: TaskRecord[]): DfsEntry[] {
  const byParent = groupByParent(tasks);
  const entries: DfsEntry[] = [];
  function visit(task: TaskRecord, depth: number): void {
    entries.push({ task, depth });
    for (const child of sortSiblings(byParent.get(task.id.toString()) ?? [])) {
      visit(child, depth + 1);
    }
  }
  for (const root of sortSiblings(byParent.get(ROOT_KEY) ?? [])) visit(root, 0);
  return entries;
}

/**
 * The exact flat order `compactList` assigns sequential numbers to: pre-order DFS order, skipping
 * session-NEW items entirely, archived tasks (their own separate `A`-numbered group), and `done`
 * tasks unless `opts.showDone`. `compactList` calls this for its own numbered rows.
 *
 * CALLER STATUS (grep-verified 2026-08-30): NO production caller. Only `display.test.ts` and
 * `compactList` below import it, and `compactList` has no production caller either — so the pair
 * is reachable exclusively through its own tests. VERDICT: DEAD CODE, not a gap. It was exported
 * so the wizard could map a picked LIST NUMBER back to a task record; the step protocol removed
 * numbered picking outright — every page addresses a task by its short id — so nothing needs a
 * number→record mapping any more. Kept, not deleted: it is the numbering rule `compactList`'s
 * documented format depends on.
 */
export function compactOrder(tasks: TaskRecord[], opts: CompactListOptions = {}): TaskRecord[] {
  const newIds = new Set(opts.sessionNew ?? []);
  return dfsPreOrder(tasks)
    .filter(({ task }) => !newIds.has(shortId(task.id)))
    .filter(({ task }) => task.state !== 'archived')
    .filter(({ task }) => task.state !== 'done' || opts.showDone)
    .map(({ task }) => task);
}

/**
 * CALLER STATUS (grep-verified 2026-08-30): NO production caller — the only importer is
 * `display.test.ts`. VERDICT: DEAD CODE, not a gap. It rendered the interactive wizard's browse
 * menu, and the wizard is gone (the non-step CLI was deleted); every task listing the step
 * protocol prints — the `order` page, the `work` hub, the router's next-work block — is built
 * inside `step.ts` and never calls in here. Kept rather than deleted because it is the one
 * executable statement of the compact list format documented above, and `display.test.ts` pins
 * that format; wiring it back in would be a display refactor, not a missing feature.
 */
export function compactList(tasks: TaskRecord[], opts: CompactListOptions = {}): string {
  const sessionNew = opts.sessionNew ?? [];
  const newIds = new Set(sessionNew);

  const byShortId = new Map(tasks.map(t => [shortId(t.id), t] as const));
  const newRows = sessionNew
    .map(id => byShortId.get(id))
    .filter((t): t is TaskRecord => t !== undefined)
    .map(t => `  ${'NEW'.padStart(3, ' ')}  ${shortId(t.id)}  ${formatBody(t)}`);

  const dfsEntries = dfsPreOrder(tasks);
  const depths = new Map(dfsEntries.map(({ task, depth }) => [task.id.toString(), depth]));

  const numberedRows: string[] = [];
  let nextNumber = 1;
  for (const task of compactOrder(tasks, opts)) {
    const depth = depths.get(task.id.toString()) ?? 0;
    const position = `${'·'.repeat(depth)}${nextNumber}`;
    numberedRows.push(formatRow(position, task));
    nextNumber += 1;
  }

  // Archived tasks never consume the main flat number sequence — rendered as their own bottom
  // group, `·A1`/`·A2`/… (dots still reflect depth), only when `showArchived`. Dimmed (ANSI
  // \x1b[2m…\x1b[22m) only on a real TTY — piped output (Claude's usual mode) stays plain so the
  // escape codes never pollute a transcript Claude has to parse.
  const archivedRows: string[] = [];
  if (opts.showArchived) {
    let archiveNumber = 1;
    for (const { task, depth } of dfsEntries) {
      if (newIds.has(shortId(task.id)) || task.state !== 'archived') continue;
      const position = `${'·'.repeat(depth)}A${archiveNumber}`;
      const row = formatRow(position, task);
      archivedRows.push(process.stdout.isTTY ? `\x1b[2m${row}\x1b[22m` : row);
      archiveNumber += 1;
    }
  }

  const rows = [...newRows, ...numberedRows, ...archivedRows];
  if (rows.length > MAX_COMPACT_ROWS) {
    const overflow = rows.length - MAX_COMPACT_ROWS;
    return [...rows.slice(0, MAX_COMPACT_ROWS), `… and ${overflow} more`].join('\n');
  }
  return rows.join('\n');
}

/**
 * "Full text, including all annotations" for the breadcrumb box: composes every populated
 * narrative field — original (verbatim; summary is used only when original is absent), why,
 * verify (prefixed `Verify: `), dx_notes, tags (as `tags: a,b`) — joined with ' | '. Never falls
 * back to the title: the title is already the line above this one in the breadcrumb, so echoing
 * it here would print it twice. If no field is populated, returns '' and the caller omits the
 * text line entirely (the cleaner rendering vs. printing an empty `│    ` line).
 */
function fullText(task: TaskRecord): string {
  const parts: string[] = [];
  if (task.original) parts.push(task.original);
  else if (task.summary) parts.push(task.summary);
  if (task.why) parts.push(task.why);
  if (task.verify) parts.push(`Verify: ${task.verify}`);
  if (task.dx_notes) parts.push(task.dx_notes);
  if (task.tags.length > 0) parts.push(`tags: ${task.tags.join(',')}`);
  return parts.join(' | ');
}

/**
 * Renders the ancestor-chain box (spec "Breadcrumb Context Display"). `ancestors` is root-first;
 * `task` is the current leaf, marked with `→` and `[current]`. Siblings are never shown — only
 * the direct ancestor chain, per spec.
 */
export function breadcrumb(task: TaskRecord, ancestors: TaskRecord[]): string {
  const lines: string[] = [`┌${BREADCRUMB_BORDER}`];
  ancestors.forEach((ancestor, i) => {
    lines.push(`│  ${i + 1}. ${ancestor.title}`);
    const ancestorText = fullText(ancestor);
    if (ancestorText) lines.push(`│     ${ancestorText}`);
    lines.push('│');
  });
  lines.push(`│  → ${task.title}  [current]`);
  const leafText = fullText(task);
  if (leafText) lines.push(`│    ${leafText}`);
  lines.push(`└${BREADCRUMB_BORDER}`);
  return lines.join('\n');
}

/** Text column width for `messageRow` — first ~80 chars of each message
 * (spec `message` table, "Unprocessed messages": "short id + first 80 chars + timestamp"). */
const UNPROCESSED_TEXT_LEN = 80;

/** One `msg:<id>  [timestamp]  <text…>` row, shared by every message listing. Appends a
 * `[+N ctx]` marker when the message carries shared-context entries (selections/images) — full
 * entries render only in the `chain` page's drill-down, same compact-vs-full split as tasks. */
function messageRow(m: MessageRecord): string {
  const when = dateOf(m.created_at).toISOString();
  const ctx = m.context && m.context.length > 0 ? ` [+${m.context.length} ctx]` : '';
  return `  msg:${shortId(m.id)}  [${when}]  ${truncate(m.text, UNPROCESSED_TEXT_LEN)}${ctx}`;
}

/** Full-text row for a SINGLE listed message: task extraction is decided from this listing, so
 * the verbatim text must be complete (never truncated) and fenced with explicit begin/end
 * markers — multi-line or quote-containing messages must not bleed into surrounding output. */
export function messageRowFull(m: MessageRecord): string {
  const when = dateOf(m.created_at).toISOString();
  const ctx = m.context && m.context.length > 0 ? ` [+${m.context.length} ctx]` : '';
  return [
    `  msg:${shortId(m.id)}  [${when}]${ctx}`,
    `  ───── message begin (msg:${shortId(m.id)}) ─────`,
    m.text,
    `  ───── message end (msg:${shortId(m.id)}) ─────`,
  ].join('\n');
}

/**
 * Renders a task's linked messages for context (`start`/`complete`/router listings): only the
 * OLDEST message, in full, fenced — never a truncated multi-message wall. Presenting several
 * messages at once invites skimming/truncation; pass `showAll` (state.allMessages) only when the
 * agent has explicitly asked to see the rest.
 *
 * The block says WHAT IT IS, per message, because it used to say only `Messages: N` over a body
 * byte-identical to the triage queue's — and a bare count over a fenced message reads as queue
 * DEPTH. Measured 2026-08-30: a work page printing `Messages: 1  msg:4n6t20rkltnu7dx9ejtz` was
 * read as "still unprocessed", a second triage worker was dispatched at an already-processed
 * message, and only reading this file settled it. So the heading names the messages as this
 * task's provenance and disclaims the queue, and every shown message carries its OWN lifecycle
 * line — a linked message is USUALLY processed (linking is triage) but need not be: AC-first
 * triage links with `markProcessed: false` and the message stays the unprocessed head, so a
 * blanket "already triaged" would be the same lie in the other direction.
 * `messageRowFull`'s fenced body is deliberately unchanged — that context is wanted; it was only
 * ever the unlabelled count that misled.
 */
export function linkedMessages(msgs: MessageRecord[], showAll: boolean): string {
  if (msgs.length === 0) return '';
  const lines = [
    `Originating message(s) for this task — provenance, NOT triage queue (${msgs.length} linked):`,
  ];
  const toShow = showAll ? msgs : msgs.slice(0, 1);
  toShow.forEach(m => {
    lines.push(
      m.processed_at
        ? '  already triaged — context only, there is nothing to triage here'
        : '  STILL UNPROCESSED — triage lane owns it; do not triage it from this page',
    );
    lines.push(messageRowFull(m));
  });
  if (!showAll && msgs.length > 1) {
    lines.push(`  (+${msgs.length - 1} more — add "allMessages": true and re-send to view rest)`);
  }
  return lines.join('\n');
}

/**
 * Renders the unaddressed-messages block (spec message lifecycle, gate 2): processed messages
 * whose fulfillment was never confirmed, each with its `pending:` reason — the linked not-done
 * tasks, or the explicit all-done-but-unconfirmed note. Shared by the `fulfillment` page and the
 * exit sequence's message-completeness step. Empty string when nothing is unaddressed.
 */
export function unaddressedMessagesList(items: UnaddressedMessage[]): string {
  if (items.length === 0) return '';
  const lines = ['Unaddressed messages (fulfillment not confirmed):'];
  for (const { message, pendingTasks } of items) {
    lines.push(messageRow(message));
    lines.push(
      pendingTasks.length > 0
        ? `    pending: ${pendingTasks.map(t => `${shortId(t.id)} "${t.title}" [${t.state}]`).join(', ')}`
        : '    (all linked work done — fulfillment unconfirmed)',
    );
  }
  return lines.join('\n');
}

/**
 * Renders the two-line status header shown above a rendered page (spec's status header) —
 * also used verbatim as `guide status`'s startup output. The `Active:` line is omitted entirely
 * when no task is in progress.
 */
export function statusLine(counts: TaskCounts, active?: TaskRecord): string {
  const summary =
    `[in-progress] ${counts.remaining} not done (${counts.open} open · ${counts.active} in-progress · ` +
    `${counts.blocked} blocked · ${counts.parked} parked · ${counts.feedback} feedback) · ` +
    `${counts.questions} questions · ${counts.done} done`;
  if (!active) return summary;
  return `${summary}\nActive: ${shortId(active.id)} "${active.title}"${progressSince(active)}`;
}

/** Every tally the `counts` command reports: the task states plus both lanes' occupancy. */
export interface OrchestrationCounts extends TaskCounts {
  /** Unprocessed messages the TRIAGE lane has checked out (db/messages.ts). */
  triaging: number;
  unprocessed: number;
  /**
   * The lane a live agent is OBSERVED to hold, or `null`/`undefined` when nothing is recorded
   * running — `live-lane.ts`'s read of the `.guide/agent-live-<session>-<agent>` sentinels
   * `lifecycle.sh` drops at spawn, the SAME mechanism the hook side's
   * liveness reader uses. `triaging`/`active` are message/task CHECKOUTS: a triage worker doing lane work that
   * never checks out a message (verifying a fulfillment page, say) leaves both at 0 for its whole
   * run — measured live 2026-08-16, a triage agent ran an entire session that way while
   * `counts` reported active:0 and triaging:0, printing IDLE/AWAITING-USER while it worked.
   * `liveLane` is an OBSERVATION, not an inference from queue contents, and `orchestrationState`
   * treats it as authoritative: it must win even when every other count is zero.
   */
  liveLane?: 'task' | 'triage' | null;
}

/**
 * Which state the whole orchestration is in. `active` counts TASKS only, so `active: 0` was
 * reported identically by three very different situations, and the user could not tell them
 * apart:
 *   WORKING       — a task worker holds a task. The unambiguous case.
 *   TRIAGING      — no task is held, but the triage lane has a message checked out. Triage never
 *                   claims a task, so this is a HEALTHY zero.
 *   DISPATCHING   — neither lane holds anything, yet work is queued: the main thread is between
 *                   dispatches, doing its own work (capture-message, spawning the next worker,
 *                   verifying what the last one returned). Also healthy, and the one the user
 *                   kept mistaking for the broken "an agent is working with nothing started".
 *   AWAITING-USER — nothing runnable; only questions the user must answer.
 *   IDLE          — nothing anywhere. The only state where stopping is right.
 */
export type OrchestrationState = 'AWAITING-USER' | 'DISPATCHING' | 'IDLE' | 'TRIAGING' | 'WORKING';

export function orchestrationState(counts: OrchestrationCounts): OrchestrationState {
  if (counts.active > 0) return 'WORKING';
  // OBSERVED, not inferred: a recorded live lane outranks every count below, which is exactly
  // the case a checkout-based reading can miss (see `liveLane`'s doc comment above).
  if (counts.liveLane === 'task') return 'WORKING';
  if (counts.triaging > 0) return 'TRIAGING';
  if (counts.liveLane === 'triage') return 'TRIAGING';
  if (counts.open > 0 || counts.unprocessed > 0) return 'DISPATCHING';
  if (counts.questions > 0 || counts.feedback > 0) return 'AWAITING-USER';
  return 'IDLE';
}

const ORCHESTRATION_EXPLANATION: Record<OrchestrationState, string> = {
  'WORKING': 'worker holds task',
  'TRIAGING': 'triage lane holds message; no worker holds task (triage never claims one)',
  'DISPATCHING':
    'no worker holds task; main thread is between dispatches (capturing, spawning next worker, verifying last one)',
  'AWAITING-USER': 'nothing is runnable; questions are waiting on you',
  'IDLE': 'nothing in progress and nothing queued',
};

/**
 * The one-line `counts` status. The state is named FIRST, ahead of the tallies, because the bare
 * `active: 0` that used to lead was the whole complaint: it reads as "nobody is working" in the
 * two states where somebody is.
 */
export function countsStatusLine(counts: OrchestrationCounts): string {
  const state = orchestrationState(counts);
  const blocked =
    counts.open > 0 || counts.active > 0 || counts.unprocessed > 0 || counts.questions > 0;
  return (
    `[${blocked ? 'BLOCKED' : 'OK'}] ${state} — ${ORCHESTRATION_EXPLANATION[state]}. ` +
    // `not-done` leads the tallies for the same reason the state leads the line: `open` counts
    // only what is dispatchable now, and on its own it read as "that is all that is left".
    `not-done: ${counts.remaining} (open: ${counts.open}, active: ${counts.active}, ` +
    `blocked: ${counts.blocked}, parked: ${counts.parked}, feedback: ${counts.feedback}), ` +
    `triaging: ${counts.triaging}, questions: ${counts.questions}, ` +
    `done: ${counts.done}, archived: ${counts.archived}, unprocessed: ${counts.unprocessed}`
  );
}

/** Compact relative age for `started_at` (liveness AX): how long the active task has sat since
 *  its current in-progress run began. Empty string when the task isn't stamped — AND when it is
 *  stamped but is not in progress, which is a real board state rather than a corrupt one:
 *  `setTaskState` clears the stamp on every exit from in-progress, but the `task_questions_state`
 *  DB event moves a task between 'questions' and 'open' by writing `state` alone and never touches
 *  `started_at`, so a task parked on a question and later answered keeps a stamp from a run that
 *  is over. The state is checked HERE rather than at the one call site that passes arbitrary tasks
 *  (the work page) so that no present or future caller can reintroduce the claim; the callers that
 *  pass `activeTask` are unaffected, since that query already selects on this same state. */
export function progressSince(task: TaskRecord): string {
  if (task.state !== 'in_progress' || !task.started_at) return '';
  const ageMs = Date.now() - msOf(task.started_at);
  if (Number.isNaN(ageMs) || ageMs < 0) return '';
  const mins = Math.floor(ageMs / 60_000);
  if (mins < 1) return ' (in progress, just started)';
  const hours = Math.floor(mins / 60);
  const days = Math.floor(hours / 24);
  if (days > 0) return ` (in progress since ${days}d ${hours % 24}h)`;
  if (hours > 0) return ` (in progress since ${hours}h ${mins % 60}m)`;
  return ` (in progress since ${mins}m)`;
}
