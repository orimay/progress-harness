/**
 * Harness-agnostic prompt templates for the progress-guide plugin. ONE source of truth for
 * every message the plugin injects, so Claude Code and OpenCode agents read identical
 * instructions. Templates are parameterized by the Channel — the harness-specific bits are the
 * `guideCmd` (the string that runs guide-cli from the session's cwd) and the `askTool` label
 * (the harness's ask-the-user tool). Everything else is shared verbatim.
 */

import type { GuideCounts, WorkerRole } from './core.ts';
import type { AgentWait, LiveAgent } from './liveness.ts';

export interface Channel {
  /** Command string that runs guide-cli from the session's project root. */
  guideCmd: string;
  /** Display label of the harness's ask-the-user tool, for prompt text. */
  askTool: string;
}

const PARK_TEACHING = (guideCmd: string): string =>
  [
    'Task needs USER decision? Do not ask in chat — park it as an embedded question:',
    `  ${guideCmd} step '{"page":"question","task":"<id>","ask":"<one sentence>","verify":"<done-when>","summary":"<~10 words>"}'`,
    'Write the ask to stand alone — user who answers may never have seen project. Decision, options, context in plain language.',
    `Reopens when answered: ${guideCmd} step '{"page":"answer","task":"<id>","question":"<qid>","answer":"..."}'`,
  ].join('\n');

/** The GUIDE context block injected on every real user message. */
export function injectedContext(opts: {
  captured?: string;
  next?: string;
  countsOut?: string;
  askTool: string;
}): string {
  const captured = opts.captured || '(capture-message unavailable)';
  const next = opts.next || '(guide-cli unavailable)';
  const counts = opts.countsOut || '(guide-cli unavailable)';
  return [
    '=== GUIDE (auto-injected) ===',
    '',
    'guide-cli only — never Edit/Write task state.',
    '',
    'Capture:',
    captured,
    '',
    'Next:',
    next,
    '',
    `Counts: ${counts}`,
    '',
    'Task needs USER decision? Park it on the task, do not ask in chat:',
    '  step \'{"page":"question","task":"<task id>","ask":"<one sentence>","verify":"<done-when>","summary":"<~10 words>"}\'',
    `Write the ask to stand alone: decision, options, context in plain language. Each answer → record on task (reopens for work): step '{"page":"answer","task":"<id>","question":"<question id>","answer":"..."}'.`,
    '',
    `Once all else drained, remaining questions go out as back-to-back ${opts.askTool} calls of at most 4 questions each, one after another with no work in between, until ZERO questions remain parked.`,
    '',
    'Help: {"help":"<page>"} or {"help":"contract"}',
    '',
    '=== END GUIDE ===',
  ].join('\n');
}

/**
 * PUSH block: triage runs in parallel with execution, so the task an agent is executing right now
 * can acquire a new requirement mid-flight. The harness delivers this as soon as it can — on the
 * worker's very next tool call — instead of waiting for its next guide-cli read, which may be an
 * hour of edits away. The notice text itself comes from the tracker (`change_notice`), and the
 * tracker clears it as it hands it over, so this block is shown exactly once per change.
 *
 * This block is the ONLY thing that interrupts a running task worker, and that is the user's rule,
 * not an optimisation: a new message waits by default, and only one that UPDATES the task being
 * executed is allowed to stop the worker mid-flight — see `TASK_LANE_FOREGROUND_TRADEOFF`. The
 * routing that enforces it is `routeTaskChange`; by the time this block renders, the decision that
 * this message concerns THIS worker has already been made.
 */
export function taskChangedBlock(opts: {
  notice: string;
  guideCmd: string;
  /** The task that changed, when the caller could name it — it goes into the re-read command so
   *  the worker re-reads THAT task and nothing else. */
  task?: string;
}): string {
  const target = opts.task && opts.task !== '' ? opts.task : '<short-id>';
  return [
    '⚠ YOUR TASK CHANGED WHILE YOU WORKED IT — shown once, act on it before continuing:',
    '',
    opts.notice,
    '',
    // Never `step '{}'`: that is the pick-the-next-task page, and a worker holding a task is
    // forbidden to call it (one task per worker). The re-read has to NAME the task.
    `Re-read task (${opts.guideCmd} step '{"page":"show","task":"${target}"}') before next edit — plan was made against old wording.`,
    'landed on YOUR task — unrelated message would have let you finish undisturbed. Treat it as a restart of this same task with the updated context, not extra scope.',
  ].join('\n');
}

/**
 * PUSH block: the user typed something WHILE work was already running, and the transcript sweep
 * just captured it. Delivered on the tool call that found it, because the alternative is the
 * message sitting unprocessed until the current run ends — which is how an agent finishes a task
 * the user has already redirected. The words themselves are deliberately not repeated here: they
 * are in the tracker, and triage is what reads them, so the only job of this block is to make the
 * arrival impossible to miss.
 */
export function messageCapturedBlock(opts: { guideCmd: string; ids: string[] }): string {
  const many = opts.ids.length > 1;
  const list = opts.ids.map(id => `msg:${id}`).join(', ');
  return [
    `⚠ USER SENT ${many ? `${opts.ids.length} MESSAGES` : 'A MESSAGE'} WHILE YOU WORKED — captured as ${list}. Shown once:`,
    '',
    'PARENT: triage NOW, parallel with current work — spawn fresh "progress-guide:guide-triage-worker" in same message as next task worker, ' +
      `${TRIAGE_SPAWN_BACKGROUND} Message may be why to abandon current task.`,
    'WORKER: do not triage, do not widen task. Judge only whether it changes YOUR task — if so, stop and return saying so. Triage lane reads it either way.',
    '',
    `Read: ${opts.guideCmd} step '{"role":"triage","probe":true}'`,
  ].join('\n');
}

/**
 * The honest not-done pool, appended beside `open` wherever a plugin surface prints it — the
 * other half of the fix that shipped in guide-cli alone (`display.ts`'s `not-done: N (open: O,
 * active: A, blocked: B, parked: P, clarify: C)`). `remaining`/`parked` are optional on
 * `GuideCounts` (absent = a pre-`06fdf1af` guide-cli build, defaulting to 0 by `normalizeCounts`),
 * so this suppresses itself — same as guide-cli's own `index.ts`/`step.ts` (`c.remaining >
 * c.open`) — whenever the pool is unknown or matches `open` exactly, rather than print a
 * redundant or NaN-bearing parenthetical.
 */
function notDoneSuffix(counts: GuideCounts): string {
  const remaining = counts.remaining ?? 0;
  if (remaining <= counts.open) return '';
  const parked = counts.parked ?? 0;
  return (
    ` — not-done: ${remaining} (open: ${counts.open}, active: ${counts.active}, ` +
    `blocked: ${counts.blocked}, parked: ${parked}, clarify: ${counts.clarify})`
  );
}

/** One live agent, on one line: who it is, what it was spawned on, how long it has been going. */
function describeAgent(agent: LiveAgent): string {
  const desc = agent.description.replace(/\s+/g, ' ').trim();
  const secs =
    agent.startedAt === null ? null : Math.max(0, Math.floor(Date.now() / 1000) - agent.startedAt);
  const age =
    secs === null
      ? ''
      : secs >= 3600
        ? ` for ${Math.floor(secs / 3600)}h${String(Math.floor((secs % 3600) / 60)).padStart(2, '0')}m`
        : secs >= 60
          ? ` for ${Math.floor(secs / 60)}m${String(secs % 60).padStart(2, '0')}s`
          : ` for ${secs}s`;
  return `${agent.type}${desc === '' ? '' : ` (${desc})`}${age}`;
}

/**
 * The STATE readout: one line naming which of three situations the user is in right now —
 * RUNNING, IDLE or STOPPED. It answers "i don't see if the agent is still running", which the
 * lifecycle notices could not: those fire on TRANSITIONS (started / ended / died), so a user who
 * looks away between two of them has nothing to read. This is rendered on every stop decision and
 * shown to the USER (systemMessage), not only to the model.
 *
 * The states come from the tracker's own counts, the signal every harness already has:
 *   RUNNING — a task is in_progress, i.e. someone is holding it.
 *   IDLE    — nothing is in progress, but work is still queued: open tasks, unprocessed messages
 *             or questions waiting on the user. Nothing is moving that should be.
 *   STOPPED — nothing is in progress and nothing is left. The only state where stopping is right.
 * A tracker that cannot be read is reported as UNKNOWN rather than being folded into STOPPED —
 * "no work left" is exactly the claim a broken tracker cannot support.
 *
 * `live` upgrades the top state from an inference to an OBSERVATION (`readLiveAgents` in
 * `liveness.ts`): counts can only say a task is held, which stays true after the worker holding it
 * was killed — "no way to tell if the work is being processed by agent or not". With a probe:
 *   RUNNING     — an agent process is actually alive; the line names it and what it was spawned on.
 *   NOT RUNNING — a task is in progress and NOBODY is holding it (killed, crashed, never spawned).
 *                 This is the state the counts-only line reported as healthy.
 * Omitting `live` keeps the counts-only reading: a harness that cannot probe must not be mistaken
 * for a harness that probed and found nothing.
 */
export function agentStatusLine(opts: { counts: GuideCounts | null; live?: LiveAgent[] }): string {
  const prefix = 'progress-guide';
  const counts = opts.counts;
  if (!counts) {
    return `${prefix} ⚠ AGENT STATE UNKNOWN — the tracker cannot be read, so whether anything is running is unknown.`;
  }
  const queued = [
    counts.open > 0 ? `${counts.open} open${notDoneSuffix(counts)}` : '',
    counts.unprocessed > 0
      ? `${counts.unprocessed} unprocessed message${counts.unprocessed === 1 ? '' : 's'}`
      : '',
    counts.questions + counts.clarify > 0
      ? `${counts.questions + counts.clarify} question${counts.questions + counts.clarify === 1 ? '' : 's'} waiting on you`
      : '',
  ].filter(part => part !== '');
  const held = `${counts.active} task${counts.active === 1 ? '' : 's'} in progress`;
  const behind =
    queued.length > 0 ? `; ${queued.join(', ')} behind it` : '; nothing queued behind it';
  if (opts.live && opts.live.length > 0) {
    const who = opts.live.map(describeAgent).join(', ');
    return `${prefix} ● AGENT RUNNING — ${who}${counts.active > 0 ? `; ${held}` : '; no task in progress'}${
      queued.length > 0 ? `, ${queued.join(', ')} behind it` : ''
    }.`;
  }
  if (opts.live && counts.active > 0) {
    return `${prefix} ⚠ AGENT NOT RUNNING — ${held}, but no agent process is alive to work ${counts.active === 1 ? 'it' : 'them'} (crashed, killed, or not spawned yet)${
      queued.length > 0 ? `; ${queued.join(', ')} behind it` : ''
    }.`;
  }
  if (counts.active > 0) {
    return `${prefix} ● AGENT RUNNING — ${held}${behind}.`;
  }
  if (queued.length > 0) {
    return `${prefix} ○ AGENT IDLE — no task is in progress; ${queued.join(', ')}.`;
  }
  return `${prefix} ■ AGENT STOPPED — no task is in progress and no work is left.`;
}

/** Stop-hook block when actionable work remains — forces one more unit of work. */
export function stepBlock(opts: { guideCmd: string; stepOut: string }): string {
  return [
    'SESSION NOT COMPLETE — work this now (run via Bash: ' +
      `${opts.guideCmd} step '<STEP JSON + fields>'; copy the STEP line from the page below):`,
    '',
    opts.stepOut || '(guide step returned nothing)',
    '',
    PARK_TEACHING(opts.guideCmd),
  ].join('\n');
}

/** Stop-hook block fallback when the step page came back empty. */
export function stepBlockFallback(opts: { guideCmd: string; counts: GuideCounts }): string {
  const { open, active, unprocessed } = opts.counts;
  return [
    `SESSION NOT COMPLETE — ${open} open, ${active} in-progress, ${unprocessed} unprocessed` +
      `${notDoneSuffix(opts.counts)}. Next: ${opts.guideCmd} step '{}'`,
    '',
    PARK_TEACHING(opts.guideCmd),
  ].join('\n');
}

/**
 * Stop-hook block for the PARENT in WORKER mode: actionable work remains, and this runtime
 * delegates guide work to a guide-worker subagent — so the parent must NOT run guide steps
 * itself; it re-spawns the worker (with the marker line) and lets the worker gate drive it.
 */
export function workerParentStepBlock(opts: {
  guideCmd: string;
  counts: GuideCounts;
  marker?: string;
  roles?: WorkerRole[];
  /** The step page the gate already ran — handed to the task worker as its brief. */
  stepOut?: string;
  /**
   * The wait the PARENT recorded for the task currently in progress, once the gate has checked it
   * is unexpired and names that same task (`readAgentWaits`). Present = a named agent really is
   * holding the lane, so the wait wording drops its resume path; absent = the block cannot tell,
   * and says so in full.
   */
  heldBy?: AgentWait;
  /**
   * The in-progress task's holder was PROVEN gone by a liveness probe (see `taskLaneAbandoned` in
   * engine.ts). The lane reads as held from `active` alone, so without this the block would tell the
   * parent to wait for a worker that does not exist.
   */
  taskLaneAbandoned?: boolean;
  /**
   * Same reading for the TRIAGE lane: the checked-out message's triage run was PROVEN gone. Without
   * it the block says "A triage worker is ALREADY running" over a checkout nobody holds, and asks
   * the parent to work out from the outside whether that is true.
   */
  triageLaneAbandoned?: boolean;
}): string {
  const { open, active, unprocessed } = opts.counts;
  const lines = [
    `SESSION NOT COMPLETE — open work (${open} open, ${active} in-progress, ${unprocessed} unprocessed)${notDoneSuffix(opts.counts)}. ` +
      'Runtime delegates to guide-worker subagent — parent does NOT run guide steps itself, except ONE that names + starts the task it hands over.',
    '',
  ];
  if (opts.roles && opts.roles.length > 0) {
    lines.push(
      ...laneSpawnLines({
        roles: opts.roles,
        guideCmd: opts.guideCmd,
        marker: opts.marker,
        active,
        triaging: opts.counts.triaging,
        stepOut: opts.stepOut,
        heldBy: opts.heldBy,
        taskLaneAbandoned: opts.taskLaneAbandoned,
        triageLaneAbandoned: opts.triageLaneAbandoned,
      }),
    );
    lines.push(
      '',
      'Workers cannot ask user — park every decision as embedded question, return to parent.',
      '',
      WORKER_STAGNANT_VALVE,
    );
    return lines.join('\n');
  }
  lines.push(
    'Spawn a FRESH "progress-guide:guide-worker" for NEXT task — one worker, ONE task.',
    '  Spawn it in the FOREGROUND (run_in_background: false) and wait — the worker while it works. Task worker ALREADY running? Do not spawn second — wait for it and spend the wait on messages.',
    TASK_LANE_FOREGROUND_TRADEOFF,
  );
  if (opts.marker) {
    lines.push(`  Open its task with exact first line: ${opts.marker}`);
  }
  lines.push(
    ...taskBriefLines(opts.guideCmd, opts.stepOut),
    ONE_TASK_PER_WORKER,
    '',
    'Worker cannot ask user — parks every decision as embedded question, returns to parent.',
    '',
    WORKER_STAGNANT_VALVE,
  );
  return lines.join('\n');
}

/**
 * The one-task-per-worker rule, worded for the PARENT. A task worker that returns while other
 * tasks are still open has SUCCEEDED — carrying a second task would carry the first task's
 * context with it, which is exactly what the fresh spawn prevents.
 */
const ONE_TASK_PER_WORKER =
  '  Task worker executes THAT ONE task and returns. Returning while other work open = NORMAL, not stall — keep spawning a fresh worker while open tasks remain; one at a time.';

const TASK_LANE_FOREGROUND_TRADEOFF =
  '  Foreground ties you up for its whole run — user sees the worker. Mid-run messages: ' +
  'captured into the tracker by the resident triage worker (its wait sweeps transcript, hooks dont fire in subagent); ' +
  'TRIAGE lane keeps converting the queue alongside the running worker; push channel tells that worker alone if triage changes its task. ' +
  'New message WAITS by default unless it updates the running task (then re-read + re-plan); unrelated message lets the worker finish.';

function taskBriefLines(guideCmd: string, stepOut?: string): string[] {
  const lines = [
    '  BRIEF IT WITH THE TASK — spawn prompt without task id is defect. Worker starts with no conversation: prompt MUST carry task id, done-when, context.',
    `    No id? ${guideCmd} step '{"role":"task"}' names + starts next task, prints DISPATCH brief.`,
  ];
  if (stepOut) {
    lines.push(
      '  Gate page below. If it names task (DISPATCH brief) = that is this worker task — copy brief verbatim. If none, run step above:',
      stepOut,
    );
  }
  return lines;
}

/**
 * The safety valve, worded so it triggers on genuine no-progress only: a completed task moves
 * the tracker (and resets the parent's continue budget), so it never lands here.
 */
const WORKER_STAGNANT_VALVE =
  'Worker returning without the tracker moving at all (identical counts, nothing completed/parked) → spawn one replacement. That one also unmoved → gate releases you to report the blocker to user — never loop re-spawns.';

/**
 * Stop-hook visible release for the PARENT in WORKER mode: a replacement worker was spawned but
 * returned again with the counts unchanged. This is NOT the ordinary one-task-per-worker return —
 * a completed task moves the counts and resets the budget. The parent reports the blocker to the
 * user instead of spawning into a loop (Claude re-spawns inherit the worker's stale continue
 * budget, so they defer instantly — a second no-progress return is the signal to stop, not retry).
 */
export function workerParentStagnantRelease(opts: {
  guideCmd: string;
  counts: GuideCounts;
}): string {
  const { open, active } = opts.counts;
  return [
    'progress-guide NON-STOP: replacement guide-worker returned again with no tracker progress ' +
      `(nothing completed/parked) — releasing stop. Open work remains (${open} open, ` +
      `${active} in-progress): ${opts.guideCmd}`,
    '',
    'Report blocker to user (or run guide command above to inspect).',
  ].join('\n');
}

/** Stop-hook block for fulfillment-ready messages (verify requests done IN FULL). */
export function fulfillmentBlock(opts: { stepOut: string }): string {
  return [
    'SESSION NOT COMPLETE — fulfillment needed (verify requests were done IN FULL):',
    '',
    opts.stepOut || 'unverified completed messages remain',
  ].join('\n');
}

/** Stop-hook block when counts failed / returned unparseable JSON — fail-closed. */
export function countsErrorBlock(opts: { countsExit: number; countsOutput: string }): string {
  const heading =
    opts.countsExit === 0
      ? "guide-cli 'counts --json' returned unparseable output — failing closed"
      : `guide-cli 'counts --json' failed (exit ${opts.countsExit}) — failing closed, cannot verify open work`;
  return [heading, '', opts.countsOutput || '(no output)'].join('\n');
}

/** Stop-hook block while questions remain — forces the agent to drain the whole parked queue. */
export function questionAskBlock(opts: {
  guideCmd: string;
  askTool: string;
  counts: GuideCounts;
}): string {
  const { questions, clarify } = opts.counts;
  return [
    `SESSION NOT COMPLETE — ${questions} question(s), ${clarify} clarification(s) await the USER. Exit sequence.`,
    '',
    `Ask EVERY parked question before any other work: back-to-back ${opts.askTool} calls of at most 4 questions each (the tool's per-call cap), issued one after another with NO work in between, until zero questions remain parked — no answer is acted on until the queue is empty. Each must be answerable by someone who has never worked on this project — write standalone:`,
    "  · Lead with context: what task is, what's known, why user's call needed now.",
    "  · Choice? Concrete options + trade-offs, say what you recommend and why, don't presume answer.",
    '  · Plain user language: no task ids, page names, file paths, jargon — explain technical refs in clause.',
    'Each answer → record on task (reopens for work):',
    `  ${opts.guideCmd} step '{"page":"answer","task":"<id>","question":"<qid>","answer":"<their words>"}'`,
    '',
    'Keep asking until NO questions remain — including new ones surfacing from answers. Do NOT work reopened tasks until no questions remain. Do NOT stop while questions remain.',
  ].join('\n');
}

/** Stop-hook visible release after MAX_CONTINUES stagnant blocked stops. */
export function stagnantRelease(opts: {
  guideCmd: string;
  counts: GuideCounts;
  continues: number;
}): string {
  return [
    `progress-guide NON-STOP: ${opts.continues} blocked stops with no tracker progress — ` +
      `releasing the stop. Open work remains (${opts.counts.open} open, ${opts.counts.active} in-progress): ` +
      opts.guideCmd,
  ].join('\n');
}

/**
 * Stop-hook visible release when the task lane is held by a worker this session did not spawn
 * synchronously (a foreground worker this session spawns blocks the Agent call itself, so by the
 * time Stop fires it has already returned — reaching here at all means the holder is a peer
 * session's own worker, or a record whose owner already exited). There is nothing this session
 * can watch for: no in-process worker means no task-notification, and the shared tracker is the
 * only channel a peer's progress would show up on, which polling was the wrong way to read.
 * Ending the turn cleanly and reacting to the next real signal — a new user message, or a
 * task-notification from an agent this session actually spawned — replaces the hold entirely.
 */
export function heldElsewhereRelease(opts: { guideCmd: string; counts: GuideCounts }): string {
  return [
    `progress-guide: task lane held by a worker outside this session (${opts.counts.open} open, ` +
      `${opts.counts.active} in-progress) — nothing here to spawn or watch. Ending the turn; the next ` +
      `real signal (a new message, or a task-notification from a worker this session spawned) is what ` +
      `resumes it, not a check-back. ${opts.guideCmd} step '{"role":"task"}' re-surfaces the same task ` +
      'once it is free, if this session is what picks it back up.',
  ].join('\n');
}

/** Stop-hook visible release at the pre-tracker HARD_MAX ceiling. */
export function hardCeilingRelease(opts: { guideCmd: string; continues: number }): string {
  return [
    `progress-guide NON-STOP: hard ceiling (${opts.continues} blocked stops this turn, ` +
      `tracker unreachable or stagnant) — releasing. Open work may remain: ${opts.guideCmd}`,
  ].join('\n');
}

/**
 * The standing rule about WHETHER to ask at all, carried by both ask-guard renderers.
 *
 * It lives in the block message rather than only in the README because this is the one surface the
 * caller is guaranteed to read at the exact moment it is tempted: prose in a doc is read at session
 * start, if at all. The user's own words, sent while roughly a dozen tasks were open and the
 * orchestrator had stopped a productive dispatch chain to offer four ways of fitting four buttons
 * into a 390px footer: "Also, why do you ask questions when we have tons of open tasks?" Their
 * answer to the ask was a question back — "Didn't we have a scroll menu, the horizontal one?" —
 * because `ScrollMenuHorizontal.vue` already existed and already had the behaviour being asked
 * about. The ask was pure interruption, and reading the repo would have replaced it.
 *
 * Note the second line: being ALLOWED to ask is not evidence that asking is warranted. The guard
 * releases on coarse counts and cannot see whether the repo already answers the question.
 */
const ASK_LAST_RESORT =
  'Before ANY question, check whether the codebase already answers it (read components/tests/docs touching it). ' +
  'Reserve interactive ask for a decision only the user can make (preference/priority/intent) AND that blocks all remaining work; ' +
  'everything else PARKED. While work open, answer = keep dispatching workers, not ask. Being permitted to ask is not evidence asking warranted.';

/** Ask-guard block: a user question was attempted while actionable work remains. */
export function askGuardBlock(opts: { guideCmd: string; counts: GuideCounts }): string {
  const { open, active, unprocessed } = opts.counts;
  return [
    `BLOCKED: question to user attempted with open work (${open} open, ${active} in-progress, ${unprocessed} unprocessed).`,
    '',
    'Task needs USER decision? Instead of asking now, park it as an embedded question:',
    '  step \'{"page":"question","task":"<id>","ask":"<one sentence>","verify":"<done-when>","summary":"<~10 words>"}\'',
    'Write the ask to stand alone: decision, options, context in plain language.',
    'Task non-actionable until answered; reopens when answered (step \'{"page":"answer","task":"<id>","question":"<qid>","answer":"..."}\'). Then keep draining open work.',
    '',
    'Parking does NOT unlock this tool, nor does parked question: questions asked only when NO open and NO in-progress task remains. Park it, keep working board.',
    ASK_LAST_RESORT,
    `So asking waits until ${opts.guideCmd} reports open+in-progress at zero.`,
  ].join('\n');
}

/**
 * Worker-mode block for the PARENT's ask-guard: actionable work remains, and this runtime
 * delegates guide work to a guide-worker subagent — so the parent must NOT drain it (or ask).
 */
export function workerAskGuardBlock(opts: { guideCmd: string; counts: GuideCounts }): string {
  const { open, active, unprocessed } = opts.counts;
  return [
    `BLOCKED: question to user attempted with open work (${open} open, ${active} in-progress, ${unprocessed} unprocessed). Runtime delegates to guide-worker — parent does NOT run guide steps itself.`,
    'Wait for the running worker, or spawn a FRESH "progress-guide:guide-worker" for the next task if the last one returned — open work is workers\' job, one task per worker.',
    ...taskBriefLines(opts.guideCmd),
    'Task needs USER decision? Worker cannot finish it now — park it as an embedded question:',
    '  step \'{"page":"question","task":"<id>","ask":"<one sentence>","verify":"<done-when>","summary":"<~10 words>"}\'',
    'Write the ask to stand alone: decision, options, context in plain language.',
    'Task non-actionable until answered; reopens when parent records answer (step \'{"page":"answer","task":"<id>","question":"<qid>","answer":"..."}\').',
    'Only parent asks, only when board drained: parked question does not unlock this guard — keep workers going, do not interrupt for it.',
    ASK_LAST_RESORT,
    `Parent asks once ${opts.guideCmd} reports open+in-progress at zero.`,
  ].join('\n');
}

/**
 * Edit-guard block: a file-modifying tool was used while NOTHING is in progress and open tasks
 * are waiting. One message with a worker/inline branch rather than two builders: the two differ
 * only in WHO starts the task (the parent itself, or the worker it spawns), and the rest of the
 * teaching — why the tracker must own the change, and what to do if no task covers it — is
 * identical in both modes.
 */
export function editGuardBlock(opts: {
  guideCmd: string;
  counts: GuideCounts;
  tool: string;
  worker?: boolean;
  /** Which project's tracker these counts came from — see `EditGuardInput.trackerRoot`.
   * There is only one guide-cli tracker daemon per machine, so a session anchored at one
   * project asks that project's tracker even for edits to files elsewhere; naming the root
   * here keeps a cross-project block from reading as a silent, unexplained refusal. */
  trackerRoot?: string;
}): string {
  const { open } = opts.counts;
  return [
    `BLOCKED: ${opts.tool} was attempted with NO task in progress (${open} open, 0 in-progress).`,
    ...(opts.trackerRoot ? [`These counts are from the tracker at: ${opts.trackerRoot}`] : []),
    'Every file change must belong to an in_progress task — invisible to tracker otherwise: nothing to review, resume, or record.',
    ...(opts.worker
      ? [
          'Runtime delegates execution to subagent: spawn FRESH "progress-guide:guide-worker" for next open task instead of editing here — one task per worker. It starts task and does this edit under it.',
        ]
      : [
          'Start next open task first, then retry edit:',
          `  ${opts.guideCmd} step '{"page":"start","task":"<task id>"}'`,
          `  (${opts.guideCmd} step '{}' names next.)`,
        ]),
    `Change belongs to NO open task? Record it first: ${opts.guideCmd} step '{"page":"extend"}'.`,
  ].join('\n');
}

// ---------------------------------------------------------------------------
// Universal-plugin: worker-subagent messages. Used when the runtime can deal
// with subagents (capability.subagents) — the guide work is delegated to a
// worker, and the parent only supervises. A worker can NEVER ask the user
// (subagentAsks=false on both runtimes), so every question defers to parent.
// ---------------------------------------------------------------------------

/** The subagent that owns each pool. Triage and execution are separate agents, not one worker. */
const WORKER_AGENT: Record<WorkerRole, string> = {
  triage: 'progress-guide:guide-triage-worker',
  task: 'progress-guide:guide-worker',
};

/**
 * The lane's agent may not exist in the RUNNING session: harnesses resolve agent definitions at
 * session START, so a plugin agent added mid-session cannot be spawned until a restart (live
 * failure: `Agent type 'progress-guide:guide-triage-worker' not found`). The gate cannot see the
 * session's agent registry, so it never emits a bare name it might not resolve — it names the
 * lane's agent AND the one that has shipped with the plugin all along, briefed into the same
 * lane. `guide-worker` needs no fallback: a session without it has no progress-guide agent at all.
 */
const LANE_FALLBACK: Partial<Record<WorkerRole, string>> = {
  triage: 'progress-guide:guide-worker',
};

const LANE_DUTY: Record<WorkerRole, string> = {
  triage:
    'turns unprocessed messages into tasks and verifies fulfillment-ready work until the message queue is clear — never executes a task',
  task: 'executes EXACTLY ONE task, returns — never triages the message queue',
};

/**
 * Lines telling the parent which worker(s) to spawn. With two lanes they must go out in ONE
 * message so triage keeps converting messages while execution is already running; each worker
 * is pinned to its pool by the `role` it sends on every step call.
 */
function laneSpawnLines(opts: {
  roles: WorkerRole[];
  guideCmd: string;
  marker?: string;
  /** In-progress tasks: > 0 means the task lane is HELD, so it must not be spawned into. */
  active?: number;
  /** Checked-out unprocessed messages: > 0 means the TRIAGE lane is HELD, same rule. */
  triaging?: number;
  /** The already-run step page, handed to the task worker as its brief. See `taskBriefLines`. */
  stepOut?: string;
  /** The parent's own record of the agent holding the in-progress task. See `taskLaneRunningLines`. */
  heldBy?: AgentWait;
  /** Liveness proved the in-progress task has NO worker on it: the lane is spawnable after all. */
  taskLaneAbandoned?: boolean;
  /** The same, for the checked-out message: no triage agent is alive, so the lane is spawnable. */
  triageLaneAbandoned?: boolean;
}): string[] {
  // A task in progress is a task worker holding it right now — the one state where the task lane
  // has work but must NOT be spawned into ("never two workers of the same role"). It drops out of
  // the spawn list and gets wait-and-resume wording instead; the other lane is untouched.
  // UNLESS liveness proved otherwise: `active` is the tracker's checkout, so an in-progress task
  // whose worker is gone looks identical to one being worked, and the wait wording then tells the
  // parent to wait for nobody. A probed-empty task lane is spawnable — that spawn IS the resume.
  const taskLaneHeld =
    (opts.active ?? 0) > 0 && opts.roles.includes('task') && opts.taskLaneAbandoned !== true;
  // The triage lane records the same thing as a message checked out to a running triage run. Only
  // the machine-side respawn honoured it, so the PROSE kept telling the parent to spawn triage
  // onto a message a live triage worker already owns — the collision the task lane is spared.
  // And, like the task lane, it is only the tracker's CHECKOUT: a message checked out to a triage
  // run that never existed held this lane with nobody in it, so a probed-empty triage lane is
  // spawnable for the same reason — that spawn resumes the abandoned message.
  const triageLaneHeld =
    (opts.triaging ?? 0) > 0 && opts.roles.includes('triage') && opts.triageLaneAbandoned !== true;
  const held = new Set<WorkerRole>([
    ...(taskLaneHeld ? (['task'] as WorkerRole[]) : []),
    ...(triageLaneHeld ? (['triage'] as WorkerRole[]) : []),
  ]);
  const roles = held.size > 0 ? opts.roles.filter(role => !held.has(role)) : opts.roles;
  const lines: string[] = [];
  // Say WHY the task lane is being spawned while a task is still in progress, or the two facts
  // ("in-progress" in the header, "spawn the task lane" here) read as the gate contradicting itself
  // and the parent hedges instead of spawning.
  const taskLaneResumed =
    opts.taskLaneAbandoned === true && (opts.active ?? 0) > 0 && roles.includes('task');
  const triageLaneResumed =
    opts.triageLaneAbandoned === true && (opts.triaging ?? 0) > 0 && roles.includes('triage');
  if (taskLaneResumed) {
    lines.push(
      'In-progress task has NO worker on it (liveness probe found none in ANY session; worker died/session gone) though tracker shows checked out. ' +
        'Task lane FREE — spawning below RESUMES abandoned task, NOT a second worker. Do not wait; none there.',
      '',
    );
  }
  // Same sentence for the triage lane, and it has to be said for the same reason: the header says a
  // message is checked out, so "spawn triage" reads as the gate contradicting itself unless the
  // block states that the checkout is an orphan.
  if (triageLaneResumed) {
    lines.push(
      'Checked-out message has NO triage worker on it (probe found none; run died/never spawned) though tracker shows checked out. ' +
        'Triage lane FREE — spawning below RESUMES abandoned message, NOT a second worker. Do not wait; none there.',
      '',
    );
  }
  // The half a resume spawn was still missing: the dead run's OWN calls. Every other guide-cli page
  // renders current state, so "did my complete/capture land before I was killed?" was answerable
  // only by inference — the 2026-08-31 incident inferred wrong and re-sent, duplicating a task.
  // `{"page":"writes"}` answers it directly, and it is named ONLY here: on an ordinary dispatch
  // there is no dead run to read, and the line would be noise on the common path.
  if (taskLaneResumed || triageLaneResumed) {
    lines.push(
      'The dead run may have LANDED writes before it died — brief the replacement to read them FIRST: ' +
        `${opts.guideCmd} step '{"page":"writes","actor":"<dead session id>"}'.` +
        ' Every row there COMMITTED (do not re-send it); a call not listed never landed. A subagent shares its parent session id, so drop "actor" unless the dead run was in another session.',
      '',
    );
  }
  if (roles.length > 0) {
    lines.push(
      roles.length > 1
        ? 'Spawn a FRESH worker for BOTH lanes CONCURRENTLY — both Task calls go out in the same message, so triage converts queue while execution runs:'
        : 'Spawn a FRESH worker for the lane that has work:',
    );
  }
  for (const role of roles) {
    lines.push(
      `  "${WORKER_AGENT[role]}" — ${LANE_DUTY[role]}.`,
      `    Send "role":"${role}" in every step call (${opts.guideCmd} step '{"role":"${role}"}') — keeps it in own lane.`,
    );
    if (role === 'task') lines.push(...taskBriefLines(opts.guideCmd, opts.stepOut));
    const fallback = LANE_FALLBACK[role];
    if (fallback) {
      lines.push(
        `    "${WORKER_AGENT[role]}" not available as agent type (loads at session START)? Spawn "${fallback}" for this lane instead, briefed ${role.toUpperCase()} — same duty, same role calls.`,
      );
    }
  }
  if (opts.marker && roles.length > 0) {
    lines.push(`  Open each task with exact first line: ${opts.marker}`);
  }
  if (roles.length > 0) {
    if (roles.includes('task')) {
      lines.push(
        '  Run the TASK lane in the FOREGROUND (run_in_background: false) and wait — one subagent per task, user watches worker. Completion gate holds session open while work remains.',
        TASK_LANE_FOREGROUND_TRADEOFF,
      );
    }
    if (roles.includes('triage')) {
      lines.push(`  Run the TRIAGE lane ${TRIAGE_SPAWN_BACKGROUND}`, TRIAGE_LANE_BACKGROUND_RULE);
    }
    lines.push(
      '  Never run two workers of SAME role on one tracker; one worker at a time per lane.',
      '  Workers do work: you do not execute tasks or edit files. Message lands (step or PreToolUse announces)? ' +
        `spawn the TRIAGE lane for it ${TRIAGE_SPAWN_BACKGROUND}`,
    );
    if (roles.includes('task')) {
      lines.push(
        '  Each task gets a FRESH task worker: never continue returned one with more work. Worker starts from nothing but brief + guide-cli — keeps leftover context out of next task.',
      );
    }
  }
  if (roles.includes('task')) {
    lines.push(ONE_TASK_PER_WORKER);
  }
  if (taskLaneHeld) {
    lines.push(
      ...(lines.length > 0 ? [''] : []),
      ...taskLaneRunningLines(opts.guideCmd, opts.heldBy),
    );
  }
  if (triageLaneHeld) {
    lines.push(...(lines.length > 0 ? [''] : []), ...triageLaneRunningLines(opts.guideCmd));
  }
  return lines;
}

/**
 * The task lane, worded for the one state where it has work but cannot be spawned into: a task is
 * IN PROGRESS, i.e. a worker is holding it. Telling the parent to spawn there would contradict the
 * one-worker-per-lane rule and leave it no legal move. The resume path is what keeps that from
 * deadlocking: `active` is the tracker's record, not a liveness probe, so an in-progress task whose
 * worker never ran (or returned without completing) must still be recoverable — by ONE fresh worker
 * briefed with that same task, which is a resume, not a second worker.
 */
function taskLaneRunningLines(guideCmd: string, heldBy?: AgentWait): string[] {
  return [
    'A task worker is ALREADY running — wait for it and spend the wait on messages. No second task worker: one task, one worker.',
    ...(heldBy
      ? [
          `  ${HOLD_INSTRUCTION(guideCmd)}`,
          `  HELD BY ${heldBy.agent} (working ${heldBy.task}, Task call not returned) — live worker, not abandoned. Renew on each hold ` +
            `(lapses on own): ${WAIT_RECORD_COMMAND(heldBy.agent, heldBy.task)}`,
        ]
      : [
          '  RESUME PATH — no wait record vouches for a running task worker: task abandoned, not worked. ' +
            `Spawn ONE fresh "${WORKER_AGENT.task}" now, brief with that task (${guideCmd} step '{"role":"task"}' names it). Not a second worker.`,
          '  RECORD THE WAIT so gate stops repeating this: `active` is tracker checkout, not liveness. ' +
            `Say who you spawned on which task, then hold: ${WAIT_RECORD_COMMAND(`"${WORKER_AGENT.task}"`, '<TASK-ID>')}`,
        ]),
  ];
}

/**
 * How the parent states a wait, in one command it can run next to the hold. Deliberately plain
 * shell: the record has to survive a broken tracker (that is when the gate matters most), so it
 * goes through nothing but the filesystem — see `readAgentWaits` for why it is its own store.
 *
 * The lease is 15 minutes: the hold above is capped at ~7, so a parent that is still waiting always
 * renews well inside it, and one that stopped (or was killed, or never held at all) lets it lapse
 * within one. The expiry is the ONLY thing standing between "the Task call never returned" and a
 * gate that stays quiet forever over a worker nobody can see.
 */
const WAIT_RECORD_COMMAND = (agent: string, task: string): string =>
  `printf '%s\\n%s\\n%s\\n' "$(( $(date +%s) + 900 ))" ${agent} ${task} > ` +
  `"$CLAUDE_PROJECT_DIR/.guide/agent-wait-${task}"`;

/**
 * THE HOLD — how to wait without paying a turn for it, and without polling.
 *
 * The gate re-fires at EVERY parent turn end, and the parent has no blocking primitive of its own:
 * the only way it could satisfy a wait block was to end another turn, which emitted another "still
 * waiting" line, which re-fired the gate. Shortening the gate text does not fix that half — a
 * one-line reminder still costs one visible parent turn per fire, and what the user actually reads
 * is the parent's own stack of near-identical holding messages ("I now have quite some spam").
 *
 * An earlier version of this hold baselined `counts --json` and re-ran it in a `while`/`sleep 10`
 * shell loop until it changed. That IS polling — a fixed-interval re-read dressed up as a single
 * Bash call — and it is exactly what a worker holding on another worker's in-progress task must
 * never be told to do: it is either that poll loop or being permanently blind, and neither is
 * acceptable. The harness has a REAL event-driven primitive instead: `guide watch --role
 * <lane>` opens a SurrealDB `LIVE SELECT` on the lane's own table (`packages/guide-cli/src/watch.ts`,
 * the same primitive the triage/task lanes use to idle without polling at the START of their own
 * turn) and blocks NATIVELY — no client-side re-read loop — until a matching row is CREATEd or the
 * bound elapses. So the block hands over ONE such call instead: it watches the TRIAGE lane's table,
 * which is exactly what the text above already asks the parent to spend the wait on ("the moment
 * one lands, spawn the TRIAGE lane for it"), and it returns the moment a message lands (`woken`),
 * one was already there (`hit`), or the bound elapses (`timeout`) — never a sleep-and-poll loop.
 * Bounded well inside the harness's own 10-minute tool ceiling so it can never hang the session;
 * when it times out the gate simply fires again and re-issues the hold.
 *
 * WHY 480000 AND NOT 570000 (task bqkdhefyh3640w6t0eem): the bound has to clear the Bash timeout
 * printed beside it (600000, the tool max) by more than the wall-clock overhead the wait adds on
 * top of its own bound. Measured on this machine, 10 runs of the real `watch` CLI against a live
 * daemon, bounds from 5s to the full 240s: 494-905ms of overhead (startup to bound-open ~230-700ms; teardown is ~0 because the CLI
 * calls `process.exit`). So under a second is the honest cost — yet the field report saw a
 * `--timeout-ms 240000` wait blow through a 300000 Bash timeout and get BACKGROUNDED, i.e. ~60s
 * went somewhere guide-cli does not spend it (tool-side accounting, or machine load). The margin is
 * therefore sized for that unexplained worst case with slack, not for the measured mean: 120s here,
 * ~130x the worst overhead ever observed. 570000 left only 30s — thinner than the gap that already
 * failed once.
 */
function holdCommand(guideCmd: string): string {
  return `${guideCmd} watch --role triage --timeout-ms 480000`;
}

const HOLD_INSTRUCTION = (guideCmd: string): string =>
  'HOLD, do not re-announce — "still waiting" is spam you pay for. Use event-driven wait, not polling: ' +
  `ONE blocking Bash call (fg, timeout 600000): \`${holdCommand(guideCmd)}\` opens LIVE SELECT on message table, ` +
  "returns when message lands ('woken'/'hit') or bound elapses ('timeout') — no sleep loop. Landed message: spawn TRIAGE lane. 'timeout': gate re-fires, re-issues hold.";

/**
 * The REPEAT wait: the previous stop already rendered the wait block and the tracker has not moved
 * since, so every word of it still stands and re-rendering it only costs a re-read. One line, and
 * it still carries the hold — the reminder is the cheap half of the fix, the hold is the half that
 * removes the turn.
 */
export function waitReminderLine(opts: { guideCmd: string; counts: GuideCounts }): string {
  const { open, active, unprocessed } = opts.counts;
  return (
    `WAITING — task worker still running, nothing moved (${open} open, ${active} in-progress, ` +
    `${unprocessed} unprocessed). Previous gate instructions still stand: no second task worker, no re-announcing wait. ` +
    HOLD_INSTRUCTION(opts.guideCmd)
  );
}

/**
 * The triage lane, worded for the one state where it has work but cannot be spawned into: a
 * message is CHECKED OUT to a running triage worker. Same shape as the task lane's hold, and the
 * same reason for a resume path — `triaging` is the tracker's record, not a liveness probe, so a
 * message checked out by a run that died must still be recoverable by ONE fresh triage worker.
 */
function triageLaneRunningLines(guideCmd: string): string[] {
  return [
    'A triage worker is ALREADY running — it holds the message it checked out (one message, one worker). No second worker.',
    '  Triage = short lane, returns on own, gate fires again to name next lane. Message landing meanwhile = next triage run, not a second one now.',
    '  RESUME PATH — if NO triage worker is actually running (never spawned / returned without processing), message abandoned: ' +
      `spawn ONE fresh "${WORKER_AGENT.triage}" (${guideCmd} step '{"role":"triage"}' names it). Resumes abandoned message — not a second worker.`,
  ];
}

/** Worker block: the subagent must keep working — actionable guide work remains. */
/**
 * The TRIAGE lane's counterpart to one-task-one-worker — check-then-watch, ONE item, then die,
 * the same contract the task lane already has, in the words the gate, the triage-worker agent doc
 * and the README all repeat verbatim — one sentence, single-sourced here so the three cannot
 * drift. A triage worker's block therefore only ever means "finish the ONE message you already
 * checked out" (several turns of extract/link/done on the SAME message), never "pick up the next
 * one" — the moment that message resolves, the worker returns and the PARENT respawns a fresh
 * worker for whatever is next.
 */
/**
 * WHERE THE TRIAGE LANE RUNS — the one clause every triage spawn directive ends with, single-sourced
 * so the lane-spawn block and the message-captured push cannot drift apart on it.
 *
 * The two lanes are deliberately asymmetric, and the user's wording is the whole reason: "Triage
 * messages in BG ... But the task worker agent must be in FG ... This way, the user will see how
 * the progress goes." Backgrounding is not a general preference that leaked from the task lane —
 * it is what pays for that lane's foreground rule. A foreground task worker holds the parent for
 * its entire run; if triage were ALSO waited on, the parent would be held twice over and the queue
 * would only be converted between task runs. Backgrounded triage is what lets both lanes go out in
 * one message and actually run side by side, which is the mechanism `TASK_LANE_FOREGROUND_TRADEOFF`
 * promises the parent when it tells it a mid-run message is still consumed.
 *
 * It is also what makes the bounded LIVE SELECT wait affordable. Triage returns after its ONE
 * message (or one empty, timed-out wait) — same as the task lane returns after its one task — and
 * the PARENT respawns a fresh worker for whatever is next, a new message or another empty wait.
 * That respawn can run for the length of the wait (tens of seconds) without the parent watching it.
 * Nothing is lost by not watching it: the lane writes only to the tracker, and the push channel
 * tells the running task worker if triage changed the task under it.
 */
const TRIAGE_SPAWN_BACKGROUND =
  'in the BACKGROUND (run_in_background: true) — do NOT wait for it, so you stay free for the FOREGROUND task lane while queue converts.';

const TRIAGE_LANE_BACKGROUND_RULE =
  '  Both lanes therefore go out in ONE message and run side by side: task worker watched, triage not waited on. Triage checks table once, works AT MOST one message (or one bounded wait wakes for), returns — writes only to tracker; push channel tells running task worker if triage changes its task.';

/**
 * ONE ITEM PER WAKE — the triage lane's contract, in the words the worker itself reads.
 *
 * It ends with the residency clause on purpose. The gate CAN keep a triage worker past its item
 * (`triageResidentWait`), and for a while the surfaces did not say so: the agent prompt, this rule
 * and the worker briefs all promised an unconditional return while the gate held the lane, so
 * whichever an agent believed, something was lying to it. The rule is one item PER WAKE, not one
 * item per process: a held worker still never reaches into the queue itself, which is the property
 * the whole contract exists to protect.
 */
export const TRIAGE_ONE_ITEM_RULE =
  'TRIAGE lane = one item per wake: check table once, work AT MOST one message (or one a bounded wait wakes for), ' +
  'return the moment it resolves. Never reach into queue for second message. Being SHOWN next page = not a reason to work it. ' +
  'Parent respawns fresh worker for next item, incl. after empty timeout. ONE EXCEPTION (gates call, never yours): while ' +
  'FOREGROUND task worker holds parent, gate blocks you into bounded wait instead (counted, finite) — still one item per wake, ' +
  'work the wait-handed message only. That applies whatever page shows, queued FULFILLMENT included: gate answers with the wait, ' +
  'never the item; parent picks it up when task worker returns.';

/**
 * THE TASK LANE'S HALF OF ONE-ITEM-ONE-WORKER, in the words the held worker reads.
 *
 * A page quoted by the stop gate is not an assignment: the gate renders read-only (`"probe":true`)
 * and may only ever show the task ALREADY checked out to this lane (shared/delegate.ts, THE CLAIM
 * INVARIANT). Saying so matters because the failure looked exactly like an assignment — measured
 * 2026-08-30, a worker that had just recorded a completion was answered with "WORKER TURN NOT
 * COMPLETE" over a work page for a DIFFERENT task that was already `[in_progress]`, and its
 * contract left it nothing to do but refuse, ten times, until the continue budget ran out.
 */
const TASK_OWN_CHECKOUT_RULE =
  'Page above = task ALREADY checked out to your lane, NOT new assignment (gate renders read-only, starts nothing). ' +
  'If NOT the task you were briefed for, you were not handed it — you must not adopt it: say so, return, stop. ' +
  'Do not argue block turn after turn — budgeted, ends by itself. File what you saw: {"page":"enrich","task":"<id>","note":"<gate showed vs briefed>"}.';

export function workerStepBlock(opts: {
  guideCmd: string;
  stepOut: string;
  role?: WorkerRole;
}): string {
  return [
    'WORKER TURN NOT COMPLETE — keep working (run via Bash: ' +
      `${opts.guideCmd} step '<STEP JSON + fields>'; copy STEP line from page below):`,
    '',
    opts.stepOut || '(guide step returned nothing)',
    '',
    ...(opts.role
      ? [
          `Stay in lane: "role":"${opts.role}" in EVERY step call — another worker owns other pool.`,
          '',
        ]
      : []),
    ...(opts.role === 'triage' ? [TRIAGE_ONE_ITEM_RULE, ''] : []),
    ...(opts.role === 'task' ? [TASK_OWN_CHECKOUT_RULE, ''] : []),
    PARK_TEACHING(opts.guideCmd),
    '',
    'Cannot ask user. Park decisions, return to parent.',
  ].join('\n');
}

/** Worker release: only user-awaiting questions remain — the worker returns, the parent asks. */
export function workerDeferQuestions(opts: { guideCmd: string }): string {
  return [
    'WORKER STOP — only user-awaiting questions remain and you cannot ask the user. ' +
      `Park any pending decision as an embedded question (${opts.guideCmd} step '{"page":"question",...}') and return this to the parent — ` +
      'the parent asks the user and records the answers.',
  ].join('\n');
}

/** Worker release: the tracker is broken — the worker returns so the parent fails closed. */
export function workerDeferFailClosed(opts: { countsExit: number; countsOutput: string }): string {
  return [
    'WORKER STOP — guide-cli is unreachable and you cannot verify open work. ' +
      `Do not fabricate progress. Return this to the parent (counts exit ${opts.countsExit}):\n\n${opts.countsOutput || '(no output)'}`,
  ].join('\n');
}

/** Worker release: MAX_CONTINUES stagnant stops — the worker returns so the parent decides visibly. */
export function workerDeferStagnant(opts: {
  guideCmd: string;
  counts: GuideCounts;
  continues: number;
}): string {
  return [
    `WORKER STOP — ${opts.continues} blocked stops with no tracker progress. Return to the parent; ` +
      `open work remains (${opts.counts.open} open, ${opts.counts.active} in-progress): ${opts.guideCmd}`,
  ].join('\n');
}

/**
 * THE HELD WORKER'S ONLY VIEW OF THE COUNTER, and the reason it now has one.
 *
 * The count was always spent per FIRING of the gate — `onSubagentStop` is handed no wait history at
 * all, so `nextResidentWaits` advances on the stop whether or not the worker ran the `watch`. This
 * text did not say so and did not show the position, and that omission read as the counter being
 * broken: two byte-identical blocks look like no progress toward release when neither names which
 * of the three it is (task a3rakbbunnw75qr502y4, reported after ~37 minutes of idle lane across
 * eight runs, every wait timing out on an empty queue). A worker under a zero-wait budget then has
 * no way to tell a hold with one stop left from one with four — which is exactly the fact needed to
 * decide whether stopping again is cheaper than arguing with the gate.
 *
 * So the remaining count is printed, and the sentence that promises the escape hatch names what
 * spends it. `waits`/`cap` are the values the decision actually used, `cap` being the MINIMUM-
 * combined one that binds — advertising the long verified number on a speculative hold would
 * restate the same lie in numbers.
 *
 * THE TWO TIMEOUTS PRINTED BELOW (task bqkdhefyh3640w6t0eem): the Bash timeout is now the tool max
 * 600000 against a 240000 bound — 360s of margin. It used to say 300000, i.e. 60s, and that gap
 * lost in the field: the wait was moved to the background and its result survived only in a
 * scratchpad task-output file no instruction names. Measured, the wait's own overhead is under a
 * second (10 real CLI runs, incl. one at the full 240000 bound: 494-905ms), so the 60s went somewhere guide-cli does not spend it —
 * which is exactly why the margin is generous rather than fitted. The 240000 bound itself is
 * unchanged on purpose: it is the residency unit the counter above is reasoned about in.
 */
export function triageResidentWait(opts: { guideCmd: string; waits: number; cap: number }): string {
  const spent = opts.waits + 1;
  return [
    'STAY IN TRIAGE LANE — task worker running. Returning empties lane for rest of run (parent blocked, cannot respawn you).',
    '',
    `  ${opts.guideCmd} watch --role triage --timeout-ms 240000`,
    '  (Bash timeout 600000 — idle wait costs nothing until message lands.)',
    '',
    'hit/woken = ONE message, triage it exactly as fresh worker. timeout = nothing arrived, say so and stop. Released when task worker returns.',
    'A landed message wakes the wait immediately (measured: stdout ~50ms after the row, ~0.8s before that bound would have expired), so the row is always in-band. If the call is backgrounded anyway, nothing is checked out to you — the message stays eligible for the next watch/step — and the result is readable at the Bash tool output file it names.',
    'Held = not handed. Fulfillment check on screen = leave queued, parent picks up when task worker returns.',
    `HOLD ${spent} of ${Number.isFinite(opts.cap) ? opts.cap : 'unbounded'} (RESIDENT_WAIT_MAX_*; empty queue = short cap). ` +
      'The count is spent by this STOP, not by the wait — declining the watch still burns it down. ' +
      `So if the inference looks wrong: say so plainly, stop, and ${Number.isFinite(opts.cap) ? `${Math.max(opts.cap - spent, 0)} more stop(s)` : 'further stops'} release you. File before returning.`,
  ].join('\n');
}

/** Worker block: a subagent attempted to ask the user — it must park instead and return. */
export function workerAskAttemptBlock(opts: { guideCmd: string }): string {
  return [
    'BLOCKED: a worker subagent cannot ask the user — only the parent can.',
    '',
    PARK_TEACHING(opts.guideCmd),
    '',
    'Park the decision and return to the parent; the parent asks the user in one batch and records the answers.',
  ].join('\n');
}

/**
 * The card fed into the harness's compaction hook (`experimental.session.compacting` on OpenCode)
 * for a WORKER child session, so the worker survives its own fold: folding keeps a summary but
 * drops every per-turn block the gate injected, and a worker has no user turns at all — without
 * this card the post-fold worker is a generic assistant with no lane order. The parent re-reads
 * the ordinary mode context (workerDelegateContext/injectedContext) instead of this. Only the
 * lane duty, the role flag and the one-item/task rule are re-stated — the gate re-briefs the
 * CURRENT page on the very next stop, and the card's job is to keep the fold from wiping the lane.
 * Rendered by both runtimes' fold paths; `LANE_DUTY`/`TRIAGE_ONE_ITEM_RULE` are the same
 * single-source constants the live blocks read, so the card cannot drift from them.
 */
export function workerFoldContext(opts: {
  guideCmd: string;
  role: WorkerRole;
  countsOut?: string;
}): string {
  const laneRule =
    opts.role === 'triage'
      ? TRIAGE_ONE_ITEM_RULE
      : 'TASK LANE: work the ONE task you were briefed for — complete it or park every decision on it, then return. Never pick a second task, never triage the message queue.';
  return [
    '[progress-guide] WORKER — conversation folded; your lane standing order is preserved below:',
    '',
    LANE_DUTY[opts.role],
    `Counts: ${opts.countsOut || '(guide-cli unavailable)'}`,
    `Stay in lane: "role":"${opts.role}" in every step call (${opts.guideCmd} step '{"role":"${opts.role}"}').`,
    laneRule,
    '',
    "Cannot ask the user. Park decisions as embedded questions (step '{\"page\":\"question\",...}'); return to the parent when your lane is done or the tracker is broken.",
  ].join('\n');
}

/**
 * Context block injected in WORKER mode: this runtime can delegate guide work, so the parent
 * spawns a guide-worker subagent instead of running guide steps itself. The worker's gate is
 * enforced by the harness's subagent-completion hook; only the parent may ask the user.
 * `marker` is the harness's synthetic-turn prefix — the parent must open the worker's task with
 * it so the harness never captures the worker's own turns as user messages (zero-code skip).
 */
export function workerDelegateContext(opts: {
  guideCmd: string;
  countsOut?: string;
  askTool: string;
  marker: string;
  roles?: WorkerRole[];
  /** In-progress tasks: > 0 means the task lane is HELD, so it must not be spawned into. */
  active?: number;
  /** Checked-out unprocessed messages: > 0 means the TRIAGE lane is HELD, same rule. */
  triaging?: number;
}): string {
  const spawn =
    opts.roles && opts.roles.length > 0
      ? laneSpawnLines({
          roles: opts.roles,
          guideCmd: opts.guideCmd,
          marker: opts.marker,
          active: opts.active,
          triaging: opts.triaging,
        })
      : [
          'Spawn a FRESH "progress-guide:guide-worker", briefed ONE task.',
          '  Spawn it in the FOREGROUND (run_in_background: false) and wait — the worker while it works. Task worker ALREADY running? Do not spawn second — wait for it and spend the wait on messages.',
          TASK_LANE_FOREGROUND_TRADEOFF,
          `  Open task with exact first line: ${opts.marker}`,
          ...taskBriefLines(opts.guideCmd),
          ONE_TASK_PER_WORKER,
        ];
  return [
    '=== GUIDE (auto-injected — WORKER MODE) ===',
    '',
    "Delegate guide work to WORKER subagents. Do NOT run guide steps yourself — the ONE exception: one step that names + starts next task, whose DISPATCH brief you hand to worker. Dispatching = yours; executing = worker's.",
    '',
    `Counts: ${opts.countsOut || '(guide-cli unavailable)'}`,
    '',
    ...spawn,
    `  ${opts.guideCmd} step '<STEP JSON + fields>' — copy STEP line from each page; triage repeats until queue clear, task worker does ONE task then returns`,
    '  Park every user decision as embedded question (step \'{"page":"question",...}\') — worker cannot ask.',
    '',
    'Triage worker returns when queue clear; task worker returns when its one task done (or decision parked) — then spawn next fresh worker. It can NEVER ask — if returns with questions, drain them all via back-to-back ' +
      `${opts.askTool} calls of at most 4 questions each until none remain parked, record answers on tasks.`,
    '',
    'Worker rules (hook enforces too): triage keeps working while queue has work, task worker does exactly one task; both park questions.',
    '',
    '=== END GUIDE ===',
  ].join('\n');
}
