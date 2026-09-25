/**
 * Pure board vocabulary: everything every component needs to derive from a snapshot. Kept here so
 * components stay presentational — each maps these predicates into its own local `tv` variants.
 */
import {
  type ActivityKind,
  type BoardAgent,
  type BoardCounts,
  type BoardResolvedFinding,
  type BoardSnapshot,
  type BoardTask,
  type DiscoveredAccount,
  type EffortLevel,
  type FolderTab,
  type LaneRole,
  type LaneStep,
  type ModelInfo,
  type Profile,
  type ProfileBackend,
  TrackerRootKind,
  type TrackerRootOption,
  type WebviewIntent,
  type WorkerRole,
} from '../shared/protocol.ts';
import type { Status } from './status-palette.ts';

/** The tones components paint with; each component maps these into its own tv variants. */
export type Tone = Status | 'ok' | 'warn';

const NEEDED: WorkerRole[] = ['triage', 'task'];

/** All lanes ready: triage + task have a first step on a known, runnable profile. A step always
 *  names a model (`readLaneChains` drops one that does not), so a lane with a first step is a lane
 *  that spawns — a board that called an empty chain ready would hide its own banner over a lane
 *  that never starts. */
export function isReady(dev: BoardSnapshot['dev'] | undefined): boolean {
  const names = new Set((dev?.profiles ?? []).map(p => p.name));
  return NEEDED.every(r => {
    const step = laneSteps(dev, r)[0];
    return !!step && names.has(step.profile) && backendOk(dev, step.profile);
  });
}

/** Whether a profile's backend can actually run on this machine. */
export function backendOk(
  dev: BoardSnapshot['dev'] | undefined,
  profile: string,
): boolean {
  const p = dev?.profiles.find(x => x.name === profile);
  if (!p) return false;
  return p.backend === 'claude' || (dev?.opencodeAvailable ?? false);
}

/**
 * `feedback` reads `parked`, the same word `questions` does, because that is what the reader did to
 * it: the board's Park control writes this state, and a pill answering a press of "Park" with the
 * tracker's internal word for the column would be the row disagreeing with the button and with the
 * `Parked` heading it just moved under. The two are still told apart where the difference is worth
 * a sentence — `STATE_TITLE` below says which kind of parked each one is.
 */
export const STATE_LABEL: Record<string, string> = {
  in_progress: 'running',
  questions: 'parked',
  feedback: 'parked',
  validating: 'checking',
};

/** Plain-language explanations for task states, shown on hover. */
export const STATE_TITLE: Record<string, string> = {
  open: 'Task ready to work, not yet picked up by a worker',
  in_progress: 'Task currently being worked on by a worker',
  done: 'Task completed and verified',
  validating:
    'Its own worker called it finished — the validate lane is checking that independently. Not done until it passes, and it can still come back.',
  archived: 'Task completed and archived from the active list',
  questions:
    'Task paused waiting for a decision — answer the question to resume work',
  feedback:
    'Set aside — no worker is given it until you reopen it. Also where feedback owed to the user lands: a decision or an answer is wanted before the work goes on.',
  blocked:
    'Task cannot proceed right now — needs another task to complete or a condition to be met',
};

/** Plain-language explanations for worker roles, shown on hover. */
export const ROLE_TITLE: Record<string, string> = {
  task: 'Works on tasks from the task queue — reads acceptance criteria, makes edits, runs verification checks',
  triage:
    'Processes unprocessed messages — turns user requests into tasks and questions, one message at a time',
  validate:
    'Reviews completed work to verify it meets the requirements before marking as done',
};

/** Plain-language explanations for header/status pills, shown on hover. */
export const HEADER_PILL_TITLE: Record<string, string> = {
  tracker: 'Connected to the guide-cli tracker database',
  offline: 'Cannot reach the tracker — check that guide-cli is running',
  validate:
    'Validation stage enabled — completed work will be reviewed before marking as done',
  watch:
    'Automatic gate watcher active — workers spawn as work becomes available',
  question: 'Embedded question awaiting an answer',
};

/* ------------------------------------------------------------- redesign vocabulary (labels) ---
 *
 * EVERY on-screen word the board paints lives in this block, as data, with the sentence that
 * explains it sitting next to it. It is here rather than inline in the templates for one reason
 * that decided the whole redesign: a label and its explanation can then be enumerated ONE BY ONE
 * by a test (see `board-labels.test.ts`), so "every pill has a tooltip" is a checked property of
 * the vocabulary instead of a claim about markup nobody re-reads.
 *
 * A rendered run is still what proves the user SEES them — a `title` in source is not a tooltip.
 */

/** One tab in the top navigation: what it is called, and what is on it. */
export interface NavTab {
  name: string;
  /** Sentence-case label. Never a bare lowercase key — the tabs used to render as `board`. */
  label: string;
  title: string;
  /** What the number next to the label counts, when one is shown. */
  badgeTitle: string;
}

export const NAV_TABS: NavTab[] = [
  {
    name: 'board',
    label: 'Board',
    title:
      'What is happening right now: which folder is being worked on, what is waiting, and the one button that starts or stops the workers.',
    badgeTitle: '',
  },
  {
    name: 'flow',
    label: 'Flow',
    title:
      'The same numbers as the Board, laid out as the path work takes: where it is piling up, and what moves it on. Click a stop to see which tasks are standing there.',
    badgeTitle: '',
  },
  {
    name: 'tasks',
    label: 'Tasks',
    title:
      'Every task in this folder’s tracker, newest first within each state. Open one to read its body, acceptance criteria and done-when, or capture a new one in the box at the bottom of the panel.',
    badgeTitle:
      'How much work is still to do: tasks ready to pick up plus tasks being worked on right now. Parked, checking, blocked, done and archived rows are not counted.',
  },
  {
    name: 'all',
    label: 'All tasks',
    title:
      'Every task that is not archived, finished ones included: unfinished first, then by completion date, newest first. Filter by words, by who started it, and by whether it has subtasks.',
    badgeTitle: '',
  },
  {
    name: 'questions',
    label: 'Questions',
    title:
      'Decisions a worker parked for you. Each one has a task waiting on it — answering here lets that task continue.',
    badgeTitle: 'How many questions are waiting for your answer right now',
  },
  {
    name: 'answers',
    label: 'Answers',
    title:
      'Claude’s replies to things YOU asked it. Nothing here is something you wrote — read one and acknowledge it to take it off the board.',
    badgeTitle:
      'How many answers to your own questions are waiting for you to read',
  },
  {
    name: 'findings',
    label: 'Findings',
    title:
      'Problems workers noticed outside the task they were on — a bug, a failing test, a leftover file. Approve one to have triage turn it into a task, or dismiss it. Autoaccept and your capture policy are set here too.',
    badgeTitle: 'How many findings are waiting for you to approve or dismiss',
  },
  {
    name: 'guidance',
    label: 'Guidance',
    title:
      'What agents are told: standing rules, each filed under a tag. Tell agents something in your own words and an agent files it as rules; a worker whose task carries a tag follows its rules.',
    badgeTitle: '',
  },
  {
    name: 'profiles',
    label: 'Profiles',
    title:
      'Which account and which model does each kind of work, and which CLIs this machine can run workers through.',
    badgeTitle: 'How many worker profiles are configured',
  },
];

/**
 * THE COUNTS, REGROUPED AND SPELLED OUT. The old grid was six bare numbers under one-word labels
 * (`Parked`, `Triaging`, `Unprocessed`) with no explanation anywhere on screen, and it dropped
 * `doneToday` entirely, which the host in turn only ever sent as a literal 0. Each figure now carries the plain-language
 * label, a one-line `hint` under the number, and a full sentence on hover.
 */
export interface CountItem {
  key: keyof BoardCounts;
  label: string;
  hint: string;
  title: string;
  tone: 'active' | 'blocked' | 'done' | 'neutral' | 'open' | 'question';
}

export interface CountGroup {
  key: string;
  /** What this group of numbers is about, in the user's words. */
  label: string;
  title: string;
  items: CountItem[];
}

export const COUNT_GROUPS: CountGroup[] = [
  {
    key: 'work',
    label: 'Tasks in this folder',
    title:
      'How the tasks in the tracker this board is pointed at are currently split up.',
    items: [
      {
        key: 'open',
        label: 'Ready to work',
        hint: 'nothing blocking them',
        title:
          'Tasks that are ready to be picked up: not finished, not waiting on an answer, and not already held by a worker.',
        tone: 'open',
      },
      {
        key: 'active',
        label: 'Being worked on',
        hint: 'a worker holds them',
        title:
          'Tasks a worker is holding right now. One task at a time per lane, so this is 0 or 1 in normal running.',
        tone: 'active',
      },
      {
        key: 'validating',
        label: 'Being checked',
        hint: 'finished, not verified',
        title:
          'Tasks a worker called finished that are waiting on an independent check. They are not done — if the check fails they come back as work.',
        tone: 'active',
      },
      {
        key: 'blocked',
        label: 'Waiting on other tasks',
        hint: 'children or blockers first',
        title:
          'Tasks that cannot be picked up yet because something else has to finish first — an unfinished task they are blocked by, or their own children (a parent is blocked by its children, always). They are not stuck on you and nothing is wrong with them; they become ready to work on their own as the work under them finishes.',
        tone: 'blocked',
      },
      {
        key: 'parked',
        label: 'Waiting on you',
        hint: 'blocked by a question',
        title:
          'Tasks that cannot continue until a question on them is answered. Answer them on the Questions tab and they become ready to work again.',
        tone: 'question',
      },
      {
        key: 'remaining',
        label: 'Not finished yet',
        hint: 'everything above, added up',
        title:
          'Every task in this tracker that is neither done nor archived. The tiles above are a breakdown of this one number, so a folder full of work can never read as empty because each single lane happens to be at zero.',
        tone: 'neutral',
      },
      {
        key: 'doneSession',
        label: 'Finished here',
        hint: 'since this window opened',
        title:
          'Tasks the tracker recorded as finished while this window has been open — the same stretch of time the activity feed covers. It starts again at 0 on a reload or a folder switch: it is a sign of progress, not a total.',
        tone: 'done',
      },
    ],
  },
  {
    key: 'inbox',
    label: 'Waiting for attention',
    title:
      'The two queues that are not tasks: questions waiting on you, and messages waiting on a triage worker.',
    items: [
      {
        key: 'questions',
        label: 'Questions for you',
        hint: 'answer on the Questions tab',
        title:
          'Decisions a worker could not make on its own and parked for you. Each one holds its task still until it is answered.',
        tone: 'question',
      },
      {
        key: 'unprocessed',
        label: 'Messages to triage',
        hint: 'not yet turned into tasks',
        title:
          'Messages you sent that no triage worker has read yet. A triage worker turns each one into tasks and questions, oldest first. The moment one is picked up it moves to “Being triaged” — the two tiles never count the same message twice.',
        tone: 'open',
      },
      {
        key: 'triaging',
        label: 'Being triaged',
        hint: 'a triage worker holds them',
        title:
          'Messages a triage worker is reading right now — counted here and not under “Messages to triage”. One message at a time, so this is 0 or 1: a later message can follow up an earlier one, so each is triaged only after the ones before it. A triage worker can be running with this at 0: it is spawned first and checks the message out a moment later.',
        tone: 'active',
      },
    ],
  },
];

/**
 * What each lane is for, in the user's words — the sentence a lane row carries under its name.
 *
 * ORDER IS THE PIPELINE: triage → task → validate. A message becomes tasks, a task is worked, the
 * finished task is checked. Reading the rows top to bottom is reading the path work takes through
 * the harness, so a lane's neighbours are the lanes it hands to and receives from.
 */
export interface LaneCopy {
  role: WorkerRole;
  label: string;
  does: string;
  title: string;
}

export const LANE_COPY: LaneCopy[] = [
  {
    role: 'triage',
    label: 'Triage lane',
    does: 'reads your messages and files them as tasks and questions',
    title:
      'The lane that reads your inbox: it takes the oldest unprocessed message and turns it into tasks and questions. One message at a time. First in the pipeline — what it files is what the task lane works.',
  },
  {
    role: 'task',
    label: 'Task lane',
    does: 'picks up the next ready task and works it to done',
    title:
      'The lane that does the actual work: it takes one ready task, works it, records what it verified, and returns. One worker at a time.',
  },
  {
    role: 'validate',
    label: 'Validate lane',
    does: 'independently checks the task a worker just finished',
    title:
      'The lane that checks the work: when the task lane finishes a task it hands the id here, and a second worker — its own profile and model — verifies the claim. It runs BESIDE the task lane, so the next task starts without waiting for the check. One task at a time.',
  },
];

const NOT_READ_QUEUE =
  'The board has not read this folder’s tracker yet, so it cannot say how much is waiting for this lane.';

/**
 * HOW MUCH IS QUEUED FOR EACH LANE, painted on the lane's own head line — user ask, 2026-09-25:
 * "lanes may show how many are in waiting in queue on Boards view". Each lane counts what IT would
 * pick up next: triage the messages nobody has filed yet, task the tasks ready to work (the same
 * number as the "Ready to work" tile), validate the finished tasks handed over and not checked yet.
 *
 * `count` is null when the tracker was not read — printed as "not read", never as 0, for the same
 * reason `BoardCounts` is nullable.
 */
export function laneQueue(
  role: WorkerRole,
  counts: BoardCounts,
  validatePending: number | undefined,
): { count: null | number; text: string; title: string } {
  const queue = {
    triage: { count: counts.unprocessed, title: 'Messages you sent that the triage lane has not filed as tasks or questions yet.' },
    task: { count: counts.open, title: 'Tasks ready to work — the same number as the Ready to work tile. Tasks waiting on other tasks or on you are not counted: this lane cannot pick them up.' },
    validate: { count: validatePending ?? 0, title: 'Finished tasks handed over by the task lane and not checked yet, the one being checked included. Checked oldest first, one at a time; the queue survives a window reload.' },
  }[role];
  if (queue.count === null) return { count: null, text: 'queue not read', title: NOT_READ_QUEUE };
  return { count: queue.count, text: `${queue.count} waiting`, title: queue.title };
}

/**
 * WHICH ROW EACH RUNNING WORKER IS PAINTED ON — the one split, made once, for the whole panel.
 *
 * Two facts have to hold together and used to be two separate filters that could drift apart: a
 * worker whose role HAS a lane row belongs on that row, and a worker whose role has none is still
 * painted, below the lanes, rather than silently dropped. `role` is a closed union on this side,
 * but the snapshot crosses the webview bridge from a host that can be newer than the bundle it is
 * talking to, so an unrecognised role is a real arrival and not an impossible one.
 *
 * The result is a PARTITION: every agent handed in comes back exactly once.
 */
export function laneAgents(agents: BoardAgent[]): {
  byRole: Record<WorkerRole, BoardAgent[]>;
  other: BoardAgent[];
} {
  const byRole = Object.fromEntries(
    LANE_COPY.map(l => [l.role, [] as BoardAgent[]]),
  ) as Record<WorkerRole, BoardAgent[]>;
  const other: BoardAgent[] = [];
  for (const agent of agents) (byRole[agent.role] ?? other).push(agent);
  return { byRole, other };
}

/**
 * WHY A HELD LANE IS HELD, in the supervisor's own words.
 *
 * The board used to explain every `held` lane with one hardcoded sentence ("bind it to a profile
 * on the Profiles tab") — so the observed hold, which was the per-task attempt cap (retired on
 * 2026-09-20) on a lane whose profile WAS bound, was painted with a cause that had not happened. The supervisor already knows
 * why it held and logs it; `LaneState.laneReason` carries that same string to the board, and this
 * is where it becomes the explanation. The generic sentence survives only as the fallback for a
 * snapshot that carries no reason (an older host).
 */
export function heldTitle(reason?: string): string {
  return reason
    ? `This lane cannot start a worker: ${reason}. No hold is permanent: fix the cause and the lane picks the work up on its own, and one that keeps getting nowhere waits longer between tries rather than giving up. Look again on this row skips that wait, for when you have just fixed the cause and do not want to sit it out.`
    : 'This lane cannot start a worker — bind it to a profile on the Profiles tab. The lane starts on its own once it is bound; if it does not, Look again on this row makes it re-read the pool.';
}

/**
 * WHAT PRESSING "LOOK AGAIN" DOES, said without promising a worker.
 *
 * The press drops the wait a fruitless streak has earned and re-selects; whether anything spawns
 * depends on whether the cause is still there. A button that claimed "starts the worker" would be
 * wrong every time the cause had not been fixed, which is most of the times it gets pressed.
 */
export const LOOK_AGAIN_TITLE =
  'Make this lane look at the pool again right now, instead of waiting out the pause it takes after ' +
  'attempts that got nowhere. If the cause is still there the lane goes back to waiting and says so ' +
  'again; nothing is stopped and no worker already running is touched.';

/** The alive/dead dot next to a worker name is a colour and nothing else — this is what it means. */
export function workerAliveTitle(alive: boolean, supervised = false): string {
  if (supervised)
    return alive
      ? 'This worker process is alive, and the supervisor is looking at how it is working — the lane is still working, the violet says somebody is watching it.'
      : 'This worker process has exited while the supervisor was looking at it — the row is still shown until the lane reports it gone.';
  return alive
    ? 'This worker process is alive and working right now.'
    : 'This worker process has exited — the row is still shown until the lane reports it gone.';
}

/** What the short id badge on a task row is. Raw ids are unreadable without being named. */
export const TASK_ID_TITLE =
  'The first characters of this task’s tracker id. The full id is at the bottom of the expanded task, and is what a worker is briefed with.';

/** Hover sentence for the small origin mark on a task row, and the words a screen reader hears. */
export function originTitle(origin: 'claude' | 'user'): string {
  return origin === 'user'
    ? 'From your message — you asked for this (a child task carries its parent’s origin).'
    : 'From Claude — a finding a worker parked, or work Claude filed itself (a child task carries its parent’s origin).';
}

/** Hover sentence for each meta pill on an expanded task. They were bare words before. */
export function tagTitle(tag: string): string {
  return `Tag “${tag}” — a label filed on this task by whoever captured it, used to group related work.`;
}

export function priorityTitle(priority: string): string {
  return `Priority rank ${priority}. It is the tracker's own ordering score: the LOWER the number, the sooner this task is served.`;
}

export function linkedTitle(linked: number): string {
  return `${linked} linked item${linked === 1 ? '' : 's'} — messages or other tasks this one was filed from or refers to.`;
}

export function filesTitle(files: number): string {
  return `${files} file${files === 1 ? '' : 's'} recorded as touched by this task's work.`;
}

/**
 * THE SAME FACTS, SAID ON A ROW NOBODY HAS OPENED.
 *
 * The four below name what a count on a COLLAPSED task row means. They exist because a bare
 * `3 notes` on a row is a number with no noun a reader can trust: the expanded card explains each
 * section in a sentence (`NOTES_TITLE` and its neighbours), and a row that shows the count without
 * ever showing that sentence would be asking the reader to guess. Each one also says the count is
 * behind the expand, so the row explains its own next click.
 */
export function acProgressTitle(verified: number, total: number): string {
  return verified === total
    ? `All ${total} acceptance criteria are verified — every one carries the evidence a worker recorded for it. Expand the task to read them.`
    : `${verified} of ${total} acceptance criteria are verified; the rest carry nothing yet. Expand the task to read which, and the evidence behind each tick.`;
}

export function notesCountTitle(notes: number): string {
  return `${notes} context note${notes === 1 ? '' : 's'} added since this task was filed — background, corrections and findings. Expand the task to read them.`;
}

export function workLogCountTitle(entries: number): string {
  return `${entries} work-log entr${entries === 1 ? 'y' : 'ies'} — what workers recorded doing, finding and deciding on this task. Expand the task to read them.`;
}

export function taskMessagesCountTitle(messages: number): string {
  return `${messages} originating message${messages === 1 ? '' : 's'} — what the user actually said to cause this task. Expand the task to read them verbatim.`;
}

export function attachmentsCountTitle(attachments: number): string {
  return `${attachments} file${attachments === 1 ? '' : 's'} arrived with this task, usually pasted screenshots. Expand the task to see them and what an earlier reader recorded about each.`;
}

/**
 * WHAT A TASK IS PART OF, WHAT IS LEFT UNDER IT, AND WHAT IT IS WAITING ON — said in words.
 *
 * The three below name the relation chips on a task row. A flat list is what made them necessary:
 * nothing about a row's position says it is a piece of something bigger, that four pieces stand
 * between it and done, or that it is stalled rather than merely unclaimed — and a reader ordering
 * the list by eye needs exactly those three facts to see which item is holding the others up.
 *
 * Each chip carries the other task's ONE-LINER, not its id: `part of av16v0` says a parent exists
 * and nothing about what it is, so the row still has to be left to find out.
 */
export function parentTitle(summary: string, id: string): string {
  return `This task is one piece of “${summary}” (${id}) — finishing it is part of finishing that. The parent is a row of its own on this list.`;
}

export function childrenTitle(children: number): string {
  return children === 1
    ? '1 subtask of this task is still unfinished, so this task cannot finish until it does. Finished subtasks are not counted here.'
    : `${children} subtasks of this task are still unfinished, so this task cannot finish until they are. Finished subtasks are not counted here.`;
}

export function blockedByTitle(
  blockers: { id: string; summary: string }[],
): string {
  const named = blockers.map(b => `“${b.summary}” (${b.id})`).join(', ');
  return blockers.length === 1
    ? `Waiting on ${named}. No worker is given this task until that one is done — it is stalled, not merely unclaimed.`
    : `Waiting on ${blockers.length} unfinished tasks: ${named}. No worker is given this task until all of them are done.`;
}

/** The chip's own words — the first blocker by name, and how many more there are behind it. A
 *  chip that listed four titles would be longer than the row it sits under; the tooltip above
 *  names every one of them. */
export function blockedByLabel(blockers: { summary: string }[]): string {
  const first = blockers[0]?.summary ?? '';
  return blockers.length > 1
    ? `waiting on ${first} +${blockers.length - 1} more`
    : `waiting on ${first}`;
}

export function childrenLabel(children: number): string {
  return `${children} subtask${children === 1 ? '' : 's'} left`;
}

export function stateLabel(raw?: string): string {
  return STATE_LABEL[raw ?? ''] ?? raw ?? '';
}

export function stateTitle(raw?: string): string {
  return STATE_TITLE[raw ?? ''] ?? '';
}

export function stateTone(raw?: string): 'active' | 'blocked' | 'done' | 'open' | 'question' {
  if (raw === 'in_progress' || raw === 'validating') return 'active';
  if (raw === 'done' || raw === 'archived') return 'done';
  if (raw === 'questions' || raw === 'feedback') return 'question';
  if (raw === 'blocked') return 'blocked';
  return 'open';
}

/**
 * HOW MUCH WORK IS ON THE BOARD, as a reader would count it: the rows they would act on — ready to
 * pick up, or being worked on right now.
 *
 * Read off `stateRaw`, never `state`, because the two disagree exactly where it matters: a
 * question-held task travels as `state: 'open'` with `stateRaw: 'questions'` (see `task-order.ts`),
 * so a count keyed on `state` would fold Parked in and say the same number twice — once here and
 * once on the Questions badge. Done and archived are out for the reason the badge exists at all: a
 * number a reader cannot act on is not a size, it is noise.
 */
export function actionableTaskCount(tasks: readonly BoardTask[]): number {
  return tasks.filter(t => {
    const state = t.stateRaw ?? t.state;
    return state === 'open' || state === 'in_progress';
  }).length;
}

/** What a parked finding reports (the tracker's `FINDING_KINDS`), as its card names it. */
export const FINDING_KIND_LABEL: Record<string, string> = {
  bug: 'Bug',
  'failing-test': 'Failing test',
  leftover: 'Leftover',
  improvement: 'Improvement',
  other: 'Other',
};

/** When this webview booted, in ms. The Findings tab's audit list starts here: a reload clears it. */
export const BOOTED_AT = Date.now();

/** The decided findings the Findings tab keeps: every one decided at or after `since`. */
export function decidedSince(
  snapshot: BoardSnapshot,
  since: number = BOOTED_AT,
): BoardResolvedFinding[] {
  return (snapshot.resolvedFindings ?? []).filter(f => Date.parse(f.resolvedAt) >= since);
}

/** Task / open-question / profile counts shown next to the tab labels. */
export function tabBadge(
  activeTab: string,
  snapshot: BoardSnapshot,
): { show: boolean; count: number; tone: 'count' | 'prompt' } {
  if (activeTab === 'tasks') {
    const count = actionableTaskCount(snapshot.tasks);
    return { show: count > 0, count, tone: 'count' };
  }
  if (activeTab === 'questions')
    return {
      show: snapshot.questions.length > 0,
      count: snapshot.questions.length,
      tone: 'prompt',
    };
  // The same `prompt` tone as Questions: both tabs hold something addressed to the reader
  // personally, and this one is the direction they said they were waiting on.
  if (activeTab === 'answers') {
    const count = snapshot.notes?.length ?? 0;
    return { show: count > 0, count, tone: 'prompt' };
  }
  // `prompt` too: nothing becomes work until the reader decides on it. A held finding is the
  // reader's own "not now", so it does not ask again.
  if (activeTab === 'findings') {
    const count = (snapshot.findings ?? []).filter(f => !f.held).length;
    return { show: count > 0, count, tone: 'prompt' };
  }
  if (activeTab === 'profiles')
    return {
      show: (snapshot.dev?.profiles.length ?? 0) > 0,
      count: snapshot.dev?.profiles.length ?? 0,
      tone: 'count',
    };
  return { show: false, count: 0, tone: 'count' };
}

// ---------- Profiles / roles vocabulary ----------

/** One lane's chain, top to bottom. Empty for a lane the user has not filled in — which is a lane
 *  left unrun, and the only way to leave one unrun now. */
export function laneSteps(
  dev: BoardSnapshot['dev'] | undefined,
  role: LaneRole,
): readonly LaneStep[] {
  return dev?.laneChains?.find(c => c.role === role)?.steps ?? [];
}

export function stepAt(
  dev: BoardSnapshot['dev'] | undefined,
  role: LaneRole,
  index: number,
): LaneStep | undefined {
  return laneSteps(dev, role)[index];
}

/**
 * WHICH STEP THE LANE ACTUALLY RUNS, as far as the board can tell: the first one that is neither
 * switched off itself nor on a switched-off account. `undefined` when every step is off, which is
 * a lane the user has switched off a row at a time rather than emptied.
 *
 * The HOST decides this for real — caps, expired tokens and refused spawns are things only it
 * knows (`pickFor`) — so this is what the card SAYS, not what runs. It answers the one question
 * the card must answer without a round trip: which row is `next run` and which are stand-ins.
 *
 * It is a walk of the SWITCHES, so it names where the NEXT worker starts — never what the live one
 * runs. Switch an account off mid-run and the worker already spawned keeps it; the Board's lane row
 * reads that from the host's `LaneState.chains`.
 */
export function runningStep(
  dev: BoardSnapshot['dev'] | undefined,
  role: LaneRole,
): number | undefined {
  const off = new Set(dev?.disabledProfiles ?? []);
  const at = laneSteps(dev, role).findIndex(
    st => !st.off && !off.has(st.profile),
  );
  return at === -1 ? undefined : at;
}

export function backendLabel(backend: ProfileBackend): string {
  return backend === 'claude' ? 'Claude Code CLI' : 'opencode CLI';
}

/** What a profile is called ON SCREEN. Never its stored key: a profile IS an account, so it reads
 *  as the account's own identity (the email), with the key only as a last resort for a profile
 *  stored before profiles were account-bound and whose CLI is not installed to report a label. */
export function profileLabel(p: Profile | undefined): string {
  // oxlint-disable-next-line typescript/prefer-nullish-coalescing -- `||` is the point here: an EMPTY string (or 0) falls back too, which `??` would keep.
  return p?.account || p?.name || '';
}

/**
 * THE PROFILES SURFACE, as data: one group per DETECTED CLI, and inside it one row per discovered
 * account. Pure so the rendering has no decisions left in it — the panel only paints these rows.
 *
 * Grouping is derived from the wire, never re-discovered: `dev.accounts` already holds only the
 * CLIs that are installed (see `enumerateAccounts`), so an absent group means an absent tool rather
 * than a UI branch. A row is `inUse` when a stored profile resolves to that account, matched BOTH
 * by the stored key and by (backend, claudeConfigDir) — the second clause is what makes a profile
 * from the tool-first era (a typed name, no account) show up on the row of the account it has
 * always actually run as, instead of appearing to have vanished.
 */
export interface AccountRow {
  account: DiscoveredAccount;
  /** The stored profile bound to this account, when there is one. */
  profile?: Profile;
  inUse: boolean;
  /** This account's profile is the one roles fall back to when they have no binding of their own. */
  active: boolean;
  /** True when the stored profile predates account-bound profiles (its key is not an account id). */
  adopted: boolean;
  /**
   * This account is in `progressHarness.disabledProfiles`: switched off for EVERYTHING at once.
   * Every lane step naming it is stepped over — user ruling, 2026-09-22: "we need to be able to
   * switch off the whole profile, if needed, by a toggle, at any given time, then it is just
   * skipped to a further fallback." The account itself is untouched, which is what makes this a
   * toggle rather than "Stop using".
   */
  switchedOff: boolean;
}

export interface AccountGroup {
  backend: ProfileBackend;
  /** The CLI's name, e.g. "Claude Code CLI". */
  label: string;
  rows: AccountRow[];
}

export function accountGroups(
  dev: BoardSnapshot['dev'] | undefined,
): AccountGroup[] {
  const accounts = dev?.accounts ?? [];
  const profiles = dev?.profiles ?? [];
  const active = dev?.activeProfile ?? '';
  const groups: AccountGroup[] = [];
  for (const account of accounts) {
    const profile = profiles.find(
      p =>
        p.name === account.id ||
        (p.backend === account.backend &&
          (p.claudeConfigDir ?? '') === (account.claudeConfigDir ?? '')),
    );
    const row: AccountRow = {
      account,
      profile,
      inUse: !!profile,
      active: !!profile && profile.name === active,
      adopted: !!profile && profile.name !== account.id,
      switchedOff:
        !!profile && (dev?.disabledProfiles ?? []).includes(profile.name),
    };
    const group = groups.find(g => g.backend === account.backend);
    if (group) group.rows.push(row);
    else
      groups.push({
        backend: account.backend,
        label: backendLabel(account.backend),
        rows: [row],
      });
  }
  return groups;
}

/** "Use this account" — the only frame that creates a profile. Carries an account id and nothing
 *  else, because a profile IS the account: no name to type, no backend to declare. */
export function useAccountIntent(account: DiscoveredAccount): WebviewIntent {
  return { type: 'useAccount', accountId: account.id };
}

export function fmtTokens(n?: number): string {
  if (!n) return '';
  return n >= 1_000_000
    ? `${(n / 1_000_000).toLocaleString(undefined, { maximumFractionDigits: 1 })}M`
    : `${(n / 1000).toLocaleString(undefined, { maximumFractionDigits: 0 })}K`;
}

export function fmtPrice(n?: number): string {
  return n === undefined
    ? ''
    : `$${n.toLocaleString(undefined, { maximumFractionDigits: 2 })}`;
}

/** Price line for a model, ALWAYS present: `$0.15/$0.60`, `free` for 0/0, `price n/a` when the CLI
 *  reported none. The dropdown never skips the price, so choices read on cost. */
export function priceLabel(m: ModelInfo | undefined): string {
  const p = m?.pricing;
  if (!p || (p.input == null && p.output == null)) return 'price n/a';
  if ((p.input ?? 0) === 0 && (p.output ?? 0) === 0) return 'free';
  return `${fmtPrice(p.input ?? 0)}/${fmtPrice(p.output ?? 0)}`;
}

/** Models a backend's CLI actually offers (with specs); falls back to stored profile models. */
export function modelChoicesFor(
  dev: BoardSnapshot['dev'] | undefined,
  backend: ProfileBackend,
): ModelInfo[] {
  return dev?.modelChoices.find(m => m.backend === backend)?.models ?? [];
}

/** True until the first roster discovery has landed (see `dev.modelsLoading`). While true, the
 *  model pickers are disabled so nobody can pick against the not-yet-profiled sample. */
export function modelsLoading(dev: BoardSnapshot['dev'] | undefined): boolean {
  return !!dev?.modelsLoading;
}

/** Same-model id normalisation as the extension's `normalizeModelId`: `claude-fable-5[1m]` and
 *  `claude-fable-5-20251001` are the same model as `claude-fable-5`. */
function sameModelId(id: string): string {
  return id.replace(/\[\d+m\]$/, '').replace(/-\d{8}$/, '');
}

/** Dropdown options for a role's bound profile — the live CLI roster, plus the current binding even
 *  if the CLI no longer lists it, so the selection never silently vanishes. When the binding's id
 *  is only an alias of a listed model (dated / suffixed id), the REAL row is used — never a bare id
 *  that would drop the model's capabilities and effort levels. */
export function modelsForProfile(
  dev: BoardSnapshot['dev'] | undefined,
  profile: string,
  model?: string,
): ModelInfo[] {
  const p = dev?.profiles.find(x => x.name === profile);
  const list = p ? modelChoicesFor(dev, p.backend) : [];
  if (!model) return list;
  const linedUp = list.find(
    m => m.id === model || sameModelId(m.id) === sameModelId(model),
  );
  if (linedUp) return list;
  return [{ id: model }, ...list];
}

/** Human name for a model, readable on its own: `label (id)` when a label is known. */
export function modelTitle(m: ModelInfo): string {
  return m.label && m.label !== m.id ? `${m.label} (${m.id})` : m.id;
}

/** Small scannable fact chips for a model — capabilities, limits, price, and (when set) the bound
 *  effort. Long prose lines are hard to read, so each fact is a colour- and icon-coded chip: one
 *  glance tells what kind of fact it is (capability vs limit vs pricing vs effort) before reading
 *  the words. */
export function modelBadges(
  m: ModelInfo,
  effort?: null | string,
): { label: string; title?: string; icon?: string; chipClass?: string }[] {
  const chips: {
    label: string;
    title?: string;
    icon?: string;
    chipClass?: string;
  }[] = [];
  const cap = (icon: string, chipClass: string) => ({ icon, chipClass });
  for (const c of (m.capabilities ?? []).slice(0, 4)) {
    chips.push({
      label: c,
      title: 'capability',
      ...cap('zap', 'text-emerald-300 border-emerald-500/30'),
    });
  }
  if (m.contextWindow)
    chips.push({
      label: `${fmtTokens(m.contextWindow)} ctx`,
      title: 'context window',
      ...cap('database', 'text-sky-300 border-sky-500/30'),
    });
  if (m.maxOutput)
    chips.push({
      label: `${fmtTokens(m.maxOutput)} out`,
      title: 'max output tokens',
      ...cap('arrowUp', 'text-teal-300 border-teal-500/30'),
    });
  chips.push({
    label: priceLabel(m),
    title: 'USD per 1M tokens — input / output',
    ...cap('dollar', 'text-amber-300 border-amber-500/30'),
  });
  if (effort)
    chips.push({
      label: `effort ${effort}`,
      title: 'CLI effort / thinking level for this model',
      ...cap('sliders', 'text-violet-300 border-violet-500/30'),
    });
  return chips;
}

/** True when a backend's roster came from the fallback (CLI unreachable) rather than the live CLI. */
export function fallbackChoice(
  dev: BoardSnapshot['dev'] | undefined,
  backend: ProfileBackend,
): boolean {
  return (
    dev?.modelChoices.find(m => m.backend === backend)?.source === 'fallback'
  );
}

// ---------- Editing one step of one lane ----------

/**
 * The `setLaneStep` intent for pointing a step at another MODEL — the ONLY gesture that can create
 * a step, because a step names a model or it is not a step (see `LaneStep`).
 *
 * `profile` is passed in rather than read off the snapshot: a row the user is still filling in has
 * picked an account and nothing else, and that account exists only in the card until this frame is
 * sent. The new model has its OWN effort levels, so the level currently stored is carried over only
 * when the new model offers it, never left set to one that model would reject.
 */
export function modelIntent(opts: {
  dev: BoardSnapshot['dev'] | undefined;
  role: LaneRole;
  index: number;
  profile: string;
  model: string;
}): WebviewIntent {
  const prev = stepAt(opts.dev, opts.role, opts.index);
  const keep =
    prev?.profile === opts.profile &&
    prev?.effort &&
    (
      modelsForProfile(opts.dev, opts.profile).find(m => m.id === opts.model)
        ?.effortLevels ?? []
    ).includes(prev.effort)
      ? prev.effort
      : undefined;
  return {
    type: 'setLaneStep',
    role: opts.role,
    index: opts.index,
    profile: opts.profile,
    model: opts.model,
    ...(keep ? { effort: keep } : {}),
  };
}

/**
 * The `setLaneStep` intent for picking an EFFORT level. The model rides along so the write stays
 * atomic right after a model change (the snapshot has not come back yet when the level is
 * clicked). `''` is the "cli default" choice: the frame then carries no effort at all, so the CLI
 * decides — and the host, which merges onto the stored step, is told so by the empty string.
 */
export function effortIntent(opts: {
  role: LaneRole;
  index: number;
  profile: string;
  pick: { model: string; effort: string };
}): WebviewIntent {
  return {
    type: 'setLaneStep',
    role: opts.role,
    index: opts.index,
    profile: opts.profile,
    model: opts.pick.model,
    ...(opts.pick.effort ? { effort: opts.pick.effort as EffortLevel } : {}),
  };
}

/** Switch ONE ROW off, leaving it in the chain — the per-step half of the two off switches. The
 *  account-wide one (`setProfileEnabled`) is unchanged and still lives on the Profiles tab. */
export function stepOffIntent(
  role: LaneRole,
  index: number,
  off: boolean,
): WebviewIntent {
  return { type: 'setLaneStep', role, index, off };
}

/* ------------------------------------------------------------------ tracker root suggestions -- */

/**
 * The vocabulary of the + menu's suggestions — nearby folders holding a `.guide` (`snapshot.roots`)
 * that are not open as a tab yet. Kept here (and not in the component) so a test can assert what a
 * row MEANS without mounting anything.
 */

/** Where a candidate sits, in words: the label a row's relation chip carries. */
export function rootWhere(o: TrackerRootOption): string {
  if (o.kind === TrackerRootKind.current) return 'this folder';
  const levels = `${o.distance} level${o.distance === 1 ? '' : 's'}`;
  return o.kind === TrackerRootKind.parent ? `${levels} up` : `${levels} down`;
}

/** Hover text for the relation chip — says what the group means, not just its name. */
export function rootWhereTitle(o: TrackerRootOption): string {
  if (o.kind === TrackerRootKind.current)
    return `The folder this window is open on (${o.dir}). It is offered whether or not it holds a tracker.`;
  return o.kind === TrackerRootKind.parent
    ? `An ancestor of this folder, ${o.distance} level${o.distance === 1 ? '' : 's'} up at ${o.dir}. It holds a tracker of its own.`
    : `A folder inside this one, ${o.distance} level${o.distance === 1 ? '' : 's'} down at ${o.dir}. It holds a tracker of its own.`;
}

/** The tracker chip: present-and-what-it-is, or absent-and-what-that-means. Never bare words. */
export function rootTrackerChip(o: TrackerRootOption): {
  label: string;
  title: string;
} {
  return o.hasTracker
    ? {
        label: 'has a tracker',
        title: `${o.dir}/.guide/ already exists — picking this folder opens THAT tracker and its tasks.`,
      }
    : {
        label: 'no tracker yet',
        title: `${o.dir}/.guide/ does not exist. Picking this folder shows an empty board; nothing is created until you add a task here, and then it is created in this folder.`,
      };
}

/** Full hover text for a row: absolute path first, because that is the thing being chosen. */
export function rootTitle(o: TrackerRootOption): string {
  return `${o.dir}\n${rootWhereTitle(o)}\n${rootTrackerChip(o).title}`;
}

/** The + menu's suggestions, in the order the host enumerated them (parents up, then children
 *  down): every folder that holds a tracker and is not open as a tab already. */
export function rootOptions(
  roots: readonly TrackerRootOption[],
  tabs: readonly FolderTab[],
): {
  value: string;
  label: string;
  detail: string;
  title: string;
  where: { label: string; title: string };
}[] {
  const open = new Set(tabs.map(t => t.root));
  return roots
    .filter(o => o.hasTracker && !open.has(o.dir))
    .map(o => ({
      value: o.dir,
      label: o.label,
      detail: o.rel === '.' ? o.dir : `${o.rel} — ${o.dir}`,
      title: rootTitle(o),
      where: { label: rootWhere(o), title: rootWhereTitle(o) },
    }));
}

/**
 * The `setTrackerRoot` frame, or null when there is nothing to do. Re-picking the folder the board
 * is already on is null on purpose: the host would tear the live subscription down and rebuild it
 * against the same folder, which reads as the board blinking for no reason.
 */
export function rootIntent(current: null | string | undefined, dir: string): null | WebviewIntent {
  if (!dir || dir === current) return null;
  return { type: 'setTrackerRoot', dir };
}

export function createdAtLabel(ts?: string): string {
  if (!ts) return '';
  const d = new Date(ts);
  return Number.isNaN(d.getTime())
    ? ts
    : d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}

/**
 * CONTROLS THAT SHOW A VALUE STILL HAVE TO NAME THEMSELVES.
 *
 * A dropdown whose face reads “Claude Sonnet 4.5” and a button whose face reads “high” both paint
 * a VALUE, not a purpose: read aloud, or read for the first time, neither says what pressing it
 * would change or which of the two worker lanes it belongs to. Every one of these takes the lane
 * it governs, because the same control is painted twice on one screen (task lane and triage lane)
 * and a name that cannot tell them apart is not a name.
 *
 * They live here, beside the rest of the board's vocabulary, so `board-labels.test.ts` can walk
 * them one at a time — and so the same words serve as the control's accessible name and as its
 * hover sentence without being written twice in a template.
 */

/** Accessible name for a model dropdown: which lane's model this is. */
export function modelSelectLabel(lane: string): string {
  return `Model for the ${lane}`;
}

export function modelSelectTitle(lane: string): string {
  return `Pick which model the next ${lane} runs on — one click opens the list, one more chooses. The worker already running keeps the model it started with.`;
}

/** Accessible name for the segmented effort row. */
export function effortGroupLabel(lane: string): string {
  return `Effort level for the next ${lane}`;
}

/** `level` is '' for the CLI's own default. */
export function effortLevelLabel(lane: string, level: string): string {
  return level
    ? `Run the next ${lane} at effort ${level}`
    : `Let the CLI choose the effort for the next ${lane}`;
}

export function effortLevelTitle(lane: string, level: string): string {
  return level
    ? `Run the next ${lane} at effort “${level}” — passed to the CLI as --effort ${level} (opencode: --variant ${level}). The worker already running is not retargeted.`
    : `Pass no effort flag at all: the CLI picks how hard the model thinks for the next ${lane}.`;
}

/** The account dropdown on one row of a lane's chain. `role` is the painted lane label, e.g.
 *  "triage worker". */
export function profileSelectLabel(role: string): string {
  return `Account that runs this row of the ${role} chain`;
}

export function profileSelectTitle(role: string): string {
  return (
    `Which account this row of the ${role} chain runs as. Accounts are detected from the CLIs on ` +
    'this machine. Every one of them is offered, including an account switched off on this tab: ' +
    'the lane steps over a row it cannot run and tries the row below it instead.'
  );
}

/**
 * WHAT ONE ROW OF A LANE'S CHAIN IS DOING RIGHT NOW, in the words the card shows — user ruling,
 * 2026-09-21, still binding: no silent fallback. A lane that is running its second choice says so
 * where it is configured, not only in the log after the fact.
 *
 * ONLY WHAT THE BOARD CAN HONESTLY SEE. The two off switches are settings, so they are stated
 * flatly. A cap, an expired sign-in or a refused spawn is known to the HOST at the moment of the
 * spawn (`pickFor`) and can move the work further down between two frames — so a row below the
 * first live one reads "stands in", never "will not run".
 */
export function stepStanding(opts: {
  index: number;
  running: number | undefined;
  off: boolean;
  accountOff: boolean;
}): { label: string; title: string; tone: 'off' | 'runs' | 'standby' } {
  if (opts.off)
    return {
      label: 'switched off',
      title:
        'This row is switched off. It stays in the chain and is stepped over — switch it back on to let this lane run it again.',
      tone: 'off',
    };
  if (opts.accountOff)
    return {
      label: 'account switched off',
      title:
        'This account is switched off for everything, on the Profiles tab below. The row stands and the lane runs the next one it can.',
      tone: 'off',
    };
  if (opts.running === opts.index)
    return {
      label: 'next run',
      title:
        'The row this lane starts its next worker from. A cap, an expired sign-in or a refused spawn moves the work down the chain at the moment of the spawn, and the log and the activity feed say so when it does.',
      tone: 'runs',
    };
  return {
    label: 'stands in',
    title:
      opts.running === undefined
        ? 'Every row of this lane is switched off, so the lane runs nothing. Switch one back on.'
        : `A stand-in: the next worker of this lane starts from row #${opts.running + 1} unless it cannot serve — capped, signed out, or unable to do what the work needs — and then it walks down to this one.`,
    tone: 'standby',
  };
}

/**
 * AN ACCEPTANCE CRITERION IS NUMBERED **AND** MARKED. The number is the handle — ACs are closed by
 * a worker from the command line, one at a time, by this number — and the mark is its state.
 *
 * The list used to paint a bare `☐` in front of every line and that was removed for two reasons
 * that both still hold: the box reads as a checkbox that ought to be clickable and is not, and
 * nothing on screen said what an unticked one meant. Neither of them is an argument for showing NO
 * state, which is what was left behind — a numbered paragraph list of criteria with no way to see
 * which are already satisfied (user report, 2026-09-22: "checklist looks nothing like checklist,
 * neither feels like one"). So the state is back as a MARK rather than a box: never interactive,
 * never a bare glyph — each one carries the evidence behind it in its tooltip (`acVerifiedTitle`),
 * with the heading counting the verified ones in words and `ACS_TITLE` saying what the two marks
 * mean.
 */
export function acLabel(index: number): string {
  return `AC ${index + 1}`;
}

export function acTitle(index: number, total: number): string {
  return `Acceptance criterion ${index + 1} of ${total}. Each one is closed on its own, with its own evidence — this number is how a worker closes it.`;
}

/** The heading over the list: how many criteria there are, and how many are already closed. The
 *  count is the legend for the marks — it names what a ✓ means in words, where colour and glyph
 *  alone cannot. */
export function acsHeading(total: number, verified: number): string {
  return verified > 0
    ? `Acceptance criteria (${total}, ${verified} verified)`
    : `Acceptance criteria (${total})`;
}

export const ACS_TITLE =
  'The separately-checked criteria this task is completed against. Each one is closed on its own, with its own evidence: ✓ means a worker recorded what it ran and what that showed, ○ means nothing has been recorded against it yet. The marks are a record, not a control — a criterion is closed by the worker doing the work, never from here.';

/** The mark's own tooltip when the criterion IS closed: the evidence, so the tick can be checked
 *  rather than taken on faith. */
export function acVerifiedTitle(
  index: number,
  check: { checked: string; result: string },
): string {
  return `AC ${index + 1} is VERIFIED. Checked: ${check.checked} — result: ${check.result}. Recorded by the worker that ran it; it stands until something overturns it.`;
}

export function acOpenTitle(index: number): string {
  return `AC ${index + 1} is not verified yet — nothing has been recorded against it. A worker closes it with its own evidence while doing the work; it cannot be ticked from here.`;
}

/** The state in words, for a reader who gets no colour and no glyph. */
export function acStateLabel(verified: boolean): string {
  return verified ? 'Verified' : 'Not verified';
}

/**
 * THE CONTEXT NOTES ON A TASK, NAMED.
 *
 * Context is the half of a task that arrives after it is filed — background, a correction, a
 * finding, the user's own note — and until now the board showed none of it. Each note is painted
 * with its handle and, where it applies, one of two warnings, so a reader is never left to work
 * out on their own that a note has been retired or that its number was true only when it was
 * written.
 */
export const NOTES_TITLE =
  'Everything added to this task after it was filed: background, corrections, findings, and your own notes. Same notes and same order the tracker prints in a terminal — adding context never changes the acceptance criteria.';

export const WORK_LOG_TITLE =
  'Everything workers logged on this task — progress, findings and decisions — oldest first and in full. The same log a worker resuming this task and the validator are briefed with. Folded because it grows with every run.';

/** The heading of the folded work log: how many entries, and how many of them are findings and
 *  decisions — the lines a reader opens it for. */
export function workLogLabel(entries: readonly { kind: ActivityKind }[]): string {
  const marked = (['finding', 'decision'] as const).flatMap(kind => {
    const n = entries.filter(e => e.kind === kind).length;
    return n > 0 ? [`${n} ${kind}${n === 1 ? '' : 's'}`] : [];
  });
  return `Work log (${entries.length})${marked.length ? ` — ${marked.join(', ')}` : ''}`;
}

export function noteIndexTitle(index: number, total: number): string {
  return `Note ${index + 1} of ${total}, oldest first — the order it was added, and the same number the tracker prints beside it.`;
}

export function noteHandleTitle(id: string): string {
  return `Note id ${id} — quote it to an agent to correct or retire this note. It is derived from the note's own text, so it changes only when the text does.`;
}

export function noteRetiredTitle(supersededBy: string): string {
  return `RETIRED — this note was replaced by note ${supersededBy}, so do not act on it. It is still shown because why a ruling was replaced is part of the record.`;
}

export const NOTE_MEASURED_THEN_TITLE =
  'This note states a measurement — a count, a baseline, “it passes now” — and names no way to re-take it. It was true when it was written and nothing here claims it still is, so re-measure before acting on it.';

/**
 * THE FILES ON A TASK, NAMED.
 *
 * An attachment is a file that arrived WITH the ask — almost always a screenshot pasted into the
 * capture box. It is stored in the tracker's own database, so the card can say what it is, how big
 * it is and what an earlier reader got out of it without carrying a megabyte of image with every
 * board update. Opening one is a terminal command, and the id beside each file is what it takes.
 */
export const ATTACHMENTS_TITLE =
  'Files that arrived with this task — usually screenshots pasted into the capture box — kept in the tracker itself. Oldest first, the same list `guide attachment list` prints. What is shown here is each file’s description, not the file: open it to see the image.';

export function attachmentHandleTitle(id: string): string {
  return `File id att:${id} — how every command addresses this file. Write it to disk with “guide attachment open ${id} --out <path>”, and record what you saw with “guide attachment describe ${id} …”.`;
}

export function attachmentKindTitle(mime: string, size: string): string {
  return `A ${mime} file of ${size}, as the source reported it. The bytes are in the tracker database, not on disk — nothing here reads the file itself.`;
}

/**
 * THE FILE, SHOWN. A description is one reader's account of an image; the image is the evidence
 * the task was filed on, and a card that names it without showing it makes the reader run a
 * terminal command to see what the ask is about (user report, 2026-09-22: "images/videos are not
 * inlined").
 */
export function attachmentPreviewTitle(name: string, kind: string): string {
  return `${name}, shown as it was pasted. The ${kind} is fetched from the tracker database only for a card you opened — it never travels with the board itself, which is why it appears a moment after the rest.`;
}

/**
 * THE SMALL COPY IS A DOOR.
 *
 * USER, 2026-09-22: _"attached images could live closer to input, with preview on click"_. The
 * copy on the card is capped (`max-h-64`) so a screenshot cannot push the task off the screen it
 * was filed to explain — at that size a screenshot of a board is a shape, and none of the text in
 * it can be read. Clicking it opens the same bytes at full size over the panel.
 */
export function attachmentOpenTitle(name: string): string {
  return `Click to see ${name} at full size over the board. The copy here is deliberately small so it cannot push the rest of the task off screen; nothing else is fetched, it is the same image already loaded.`;
}

/** The one control that is always on the full-size view, said in words beside the key that does
 *  the same thing — a modal with no visible way out is a trap for anyone not reaching for Esc. */
export const IMAGE_PREVIEW_CLOSE_TITLE =
  'Put the image away and go back to the board. Esc does the same, and so does a click on the dimmed area around it.';

/** Alt text: the description when an agent wrote one, the file's own name when nobody has. */
export function attachmentAltText(name: string, description?: string): string {
  const said = (description ?? '').trim();
  return said === ''
    ? `${name} — attached to this task, not described yet`
    : said;
}

export const ATTACHMENT_LOADING_TITLE =
  'The bytes for this file are on their way from the tracker database. Nothing is wrong: the board snapshot carries no files (one runs to megabytes and the board is re-sent on every change), so each one is fetched when a reader opens the card it is on.';

export function attachmentPreviewFailedTitle(message: string): string {
  return `This file could not be read out of the tracker, so there is nothing to show: ${message}. The name, kind and size above are from the board snapshot and are still accurate.`;
}

/**
 * THE FILE BESIDE THE QUESTION THAT IS WAITING ON IT.
 *
 * USER RULING, 2026-09-22: "if no visual capability, forbid attachments, if task already there,
 * make task blocked until user describes what is on image (and let preview it)". A question asking
 * what is on a file, with only the file's NAME in reach, asks the reader to describe something they
 * are not looking at — so the held question paints the image itself, the same bytes and the same
 * `loadAttachment` frame the attachments surface below it uses.
 */
export const QUESTION_PREVIEW_TITLE =
  'The file this question is about, shown here so it can be described without scrolling away from the box the description goes in. Nothing in the fallback chain can read it, which is why a person is being asked.';

export const ATTACHMENT_UNDESCRIBED_TITLE =
  'Nobody has opened this file and written down what is in it yet, so there is nothing to read here — only the file itself. The first agent to open it is asked to record what it saw, and that description then shows in this spot for everyone after.';

/**
 * WHAT THE TASK WAS MADE OUT OF, NAMED.
 *
 * A task is written by an AGENT out of something a person said. Everything else on this card — the
 * title, the done-when, the criteria — is that agent's restatement, and the only way to tell a
 * faithful restatement from a drifted one is to read the sentence it came from. The tracker has
 * always carried it (`task.messages`) and always printed it at the top of a worker's brief
 * (`linkedMessages` in `tracker/display.ts`); the board showed it nowhere.
 *
 * The lifecycle line under each message is the tracker's own distinction and is not decorative: a
 * linked message is USUALLY triaged, because linking is what triage does, but AC-first triage links
 * with `markProcessed: false` and leaves the message at the head of the queue. Saying "already
 * triaged" over a message still waiting is the exact error `linkedMessages` was rewritten to stop.
 */
export const TASK_MESSAGES_TITLE =
  'What was actually said to cause this task — the user’s own words, verbatim, oldest first. Everything else on this card is an agent’s restatement of these, so this is what to check a task against when it looks like it drifted. The same block `guide show` prints at the top of a worker’s brief.';

export function messageHandleTitle(id: string): string {
  return `Message id msg:${id} — how every tracker command addresses it. Quote it to an agent to re-read the message, or to walk the chain of what was said around it.`;
}

export const MESSAGE_TRIAGED_TITLE =
  'Triage has already turned this message into work — this task is (part of) the result. It is here as context only: there is nothing left to do with the message itself.';

export const MESSAGE_UNPROCESSED_TITLE =
  'This message is still in the triage queue: it caused this task, but triage has not finished with it, so it may yet produce more work. The triage lane owns it — nothing here should act on it as though it were settled.';

export function messageContextTitle(count: number): string {
  return `${count} piece${count === 1 ? '' : 's'} of shared context came with this message — IDE selections or images captured alongside the words. The entries themselves are not on this card; “guide chain” prints them in full.`;
}

/** When a message was said, in full — a task is often judged by whether the ask predates a ruling,
 *  and a "Sep 21" is not enough to settle that. */
export function messageSaidAtTitle(ts: string): string {
  const d = new Date(ts);
  return Number.isNaN(d.getTime()) ? ts : `Said ${d.toLocaleString()}`;
}

/**
 * THE DECISIONS A TASK TURNED ON, NAMED.
 *
 * A question lives on its task, and the four states it can be read in are the tracker's own (see
 * `questionsBlock` in `tracker/display.ts`): waiting on the user, answered by them, answered and
 * then RETRACTED as wrong, or settled by a worker on recorded evidence. The last two are the ones
 * these titles exist for — both look like "there is an answer here" and neither is one the reader
 * should act on as the user's current word.
 */
export const TASK_QUESTIONS_TITLE =
  'Decisions this task turned on — questions parked on it, with whatever resolved each one. Every question it carries, open or resolved, in the order they were asked: the same list `guide show` prints in a terminal. The Questions tab only carries the ones still waiting on you.';

export function questionHandleTitle(id: string): string {
  return `Question id ${id} — how every command addresses this question. Quote it to an agent to answer, settle, revise or move it.`;
}

export const QUESTION_OPEN_TITLE =
  'Waiting on a decision from you. This task stays parked — no worker will pick it up — until this is answered. Answer it in the box below, or on the Questions tab with every other open question.';

export const QUESTION_ANSWERED_TITLE =
  'Answered by you, in your own words, and kept verbatim — which is why it is not editable: a recorded answer is never rewritten under a worker who has already acted on it. Ask an agent to retract it if it was wrong, and what stands instead is recorded beside it.';

export const QUESTION_SETTLED_TITLE =
  'NOT your words. A worker found that recorded evidence or the code already determined this, and wrote down what determined it — so the question cleared without costing you an interruption. Check what it names if you disagree.';

export function questionSettledByTitle(settledBy: string): string {
  return `What determined this settlement, and what to go and check if it looks wrong: ${settledBy}`;
}

export function questionRetractedTitle(replacement: string): string {
  return `RETRACTED — this recorded answer was found to be wrong, so do NOT act on it. What stands instead: ${replacement}. The words stay shown because the answer was yours and is never rewritten.`;
}

export function questionRetractedByTitle(retractedBy: string): string {
  return `What says the recorded answer was wrong — normally your own later words: ${retractedBy}`;
}

/**
 * THE ACTIVITY FEED'S VOCABULARY.
 *
 * Every line has a kind, and a bare word like "decision" next to a sentence explains nothing about
 * where that sentence came from. Each kind therefore carries a label (what it is) and a title (who
 * wrote it and why it is here) — the same rule every other control on this board follows.
 */
export const ACTIVITY_KIND_COPY: Record<
  ActivityKind,
  { label: string; title: string; tone: Tone }
> = {
  progress: {
    label: 'progress',
    title:
      'A worker’s own note of what it just finished, written to the task’s work log. It is what a later resume — and the validate lane — read to know what was actually done.',
    tone: 'active',
  },
  finding: {
    label: 'finding',
    title:
      'Something a worker learned that was not obvious, recorded in the task’s work log so nobody has to discover it twice.',
    tone: 'question',
  },
  decision: {
    label: 'decision',
    title:
      'An approach a worker chose or discarded, and why. Recorded so a change that looks missing can be judged against the reason it was not made.',
    tone: 'open',
  },
  worker: {
    label: 'worker',
    title:
      'A worker subprocess starting, returning or failing. Observed by the extension itself, not written by the worker.',
    tone: 'neutral',
  },
  lane: {
    label: 'lane',
    title:
      'A lane changing what it is doing — taking work, handing a task to the validate lane, or being unable to start a worker.',
    tone: 'done',
  },
  system: {
    label: 'harness',
    title:
      'The harness itself: your pause and resume, and the folder the board is pointed at.',
    tone: 'neutral',
  },
};

/** Clock time of a feed line, in the reader's own timezone. The date is in the hover text — the
 *  feed is a session's worth of work, so the time of day is the part that distinguishes lines. */
export function activityTime(at: string): string {
  const d = new Date(at);
  return Number.isNaN(d.getTime())
    ? '--:--:--'
    : d.toLocaleTimeString(undefined, { hour12: false });
}

/** The full stamp, for the hover — an ISO instant nobody has to translate in their head. */
export function activityTimeTitle(at: string): string {
  const d = new Date(at);
  return Number.isNaN(d.getTime()) ? at : `${d.toLocaleString()} (${at})`;
}

/**
 * How long a worker has been running — TO THE SECOND, always, and always showing the seconds digit.
 *
 * It used to round to the coarsest honest unit ("4m", "1h 12m"), which made a running counter look
 * stopped: a worker sat on "4m" for a full minute, and a worker on a long task sat on "1h 12m" for
 * an hour's worth of repaints. The seconds are the part that proves the thing is alive, so they are
 * never dropped; the minutes and hours are prefixed only once they exist.
 *
 * Pass `now` from the ticking clock (`clock.ts`) to get a counter that moves; the `Date.now()`
 * default is for the one-shot callers (titles, tests).
 */
export function runningFor(
  startedAt: string | undefined,
  now = Date.now(),
): string {
  if (!startedAt) return '';
  const ms = now - Date.parse(startedAt);
  if (!Number.isFinite(ms) || ms < 0) return '';
  const secs = Math.floor(ms / 1000);
  const mins = Math.floor(secs / 60);
  const hours = Math.floor(mins / 60);
  if (secs < 60) return `${secs}s`;
  if (mins < 60) return `${mins}m ${String(secs % 60).padStart(2, '0')}s`;
  return `${hours}h ${String(mins % 60).padStart(2, '0')}m ${String(secs % 60).padStart(2, '0')}s`;
}

/**
 * How long ago a FINISHED run ended — the counter that keeps a returned worker's row alive.
 *
 * USER REPORT, 2026-09-22: "worker validate done (261s) / is not ticking the time". Every moving
 * number on a worker row was gated on `alive` (the elapsed counter) or returned empty for a dead
 * worker (`quietFor`), so the moment a run returned the row froze on the host's one-shot
 * `done (261s)` line — a sentence that is not wrong, just not a clock. The run's duration cannot
 * move once it is over; how long ago it finished is the thing that can, and it is what a reader
 * squinting at a still row actually wants to know.
 *
 * Deliberately shares `runningFor`'s formatting: both answer "how long since this instant", and a
 * row printing `4m 09s` above and `4m 9s` below reads as two different clocks.
 */
export function endedFor(
  agent: { alive: boolean; endedAt?: string },
  now = Date.now(),
): string {
  if (agent.alive) return '';
  return runningFor(agent.endedAt, now);
}

/** Hover sentence for that counter — which of the row's two durations this one is. */
export function endedTitle(agent: { endedAt?: string }): string {
  return (
    `This run finished at ${agent.endedAt ?? 'an unrecorded time'}, and this counter ticks every second from then. ` +
    'It is time since the worker stopped, not how long it ran — the run’s own duration is on the worker row and does not change. ' +
    'The row stays until the next worker takes this lane, so a long number here means nothing has been started since.'
  );
}

/**
 * How long a worker may go without saying anything before the board stops calling it busy.
 *
 * A worker talks by calling `guide step` — reading its task, recording progress, checking a
 * criterion off. Between two of those it is thinking, reading files, running a build: minutes of
 * legitimate silence. Ten of them is not. The number is a reporting threshold only — nothing is
 * killed, nothing is respawned — so it is set where a human would start to wonder rather than where
 * a worker is provably dead.
 *
 * The clock runs on tracker calls and NOT on the worker's stdout: a `claude -p --output-format text`
 * worker prints nothing until it exits, so "the transcript grew" is not available while it matters.
 */
export const QUIET_AFTER_MS = 10 * 60 * 1000;

/**
 * "Alive" is a fact about a PROCESS. This is the fact people actually wanted: when did this worker
 * last do something. Returns an empty string while the worker is still within the quiet threshold —
 * a silence that is not worth mentioning must not be mentioned, or the warning stops meaning
 * anything.
 *
 * Falls back to `startedAt` because a worker that has not made a single step call since it spawned
 * is the WORST case of this, not an exempt one.
 */
export function quietFor(
  agent: { alive: boolean; lastStepAt?: string; startedAt?: string },
  now = Date.now(),
): string {
  if (!agent.alive) return '';
  // The floor is the SPAWN. The two stamps come from different clocks — `startedAt` is host-stamped
  // on the lifecycle update, `lastStepAt` from the step-log poll — and a silence attributed to this
  // worker that is older than this worker is always the wrong number, never a longer silence. It is
  // what the user saw: "quiet 17m" against a run 13m 45s old (fixed at source in `agents.ts`, kept
  // here because only one of these two files can be wrong at a time).
  const stamps = [agent.lastStepAt, agent.startedAt]
    .map(s => (s ? Date.parse(s) : Number.NaN))
    .filter(n => Number.isFinite(n));
  if (stamps.length === 0) return '';
  const ms = now - Math.max(...stamps);
  if (!Number.isFinite(ms) || ms < QUIET_AFTER_MS) return '';
  return `${Math.floor(ms / 60000)}m`;
}

/** Hover sentence for the quiet warning — what it does and does NOT claim. */
export function quietTitle(agent: { lastStepAt?: string }): string {
  return (
    (agent.lastStepAt
      ? 'The last thing this worker did through the tracker was that long ago. '
      : 'This worker has not touched the tracker at all since it started. ') +
    'It may still be reading, editing or running a check — this is a silence, not a verdict, and nothing is killed because of it. ' +
    'If it stays quiet, its own work log is the record of what it got done, and Stop workers ends it.'
  );
}

/**
 * What "other session" means on a feed line, and on a task the lanes are not holding.
 *
 * The tracker is one shared database. A Claude Code or OpenCode session running the progress-guide
 * plugin writes to the same tasks this panel is watching, and so did any previous window of this
 * extension. Those lines and those claims are real work — they are just not THIS harness's, and the
 * board said nothing, so a task no lane had touched read as the lane's current work.
 */
export const EXTERNAL_TITLE =
  'Written by something other than this harness — a Claude Code or OpenCode session using the same tracker, or a worker from an earlier window of this panel. It is real work on this task; no lane here is doing it.';

/**
 * The same id when the Tasks tab CANNOT show it — so it is printed, not offered as a link.
 *
 * USER REPORT, 2026-09-19: worker rows linked tasks that are not on the Tasks tab, and clicking one
 * moved to a list that does not contain it. The tab paints `snapshot.tasks`, which is the LIVE set:
 * a task the worker finished (now `done`) has left it, and so has anything that was never in this
 * folder's tracker at all. A link that leads to a list without the row is worse than no link.
 */
export function offBoardTaskTitle(taskId: string): string {
  return (
    `Task ${taskId} — the worker is on it, but the Tasks tab cannot show it: that list holds this ` +
    'folder’s unfinished tasks, and this one is either finished, archived, or from another tracker.'
  );
}

/**
 * THE SAME SENTENCE FOR A REFERENCE NOBODY IS WORKING — a `task:<id>` written into prose, or the
 * task a question is parked on. `offBoardTaskTitle` above leads with "the worker is on it", which
 * is true on a worker row and nowhere else.
 */
export function offBoardRefTitle(taskId: string): string {
  return (
    `Task ${taskId} is not on the Tasks tab: that list holds this folder’s unfinished tasks, and ` +
    'this one is either finished, archived, or from another tracker.'
  );
}

/**
 * WHAT A TASK IS CALLED, IN WORDS: its summary when it has one, else its full ask.
 *
 * One rule, because a task that reads one way on its own row and another way where it is linked is
 * two different things to the reader. The collapsed task heading, the chip on a worker row and the
 * task a question is parked on all name it with this.
 */
export function taskTitleOf(task: { ask: string; summary?: string }): string {
  return (task.summary?.trim() || task.ask).trim();
}

/** The link on a worker row and on a feed line. Says where it goes BEFORE it is clicked. */
export function taskLinkTitle(taskId: string, summary?: string): string {
  return summary
    ? `Open task ${taskId} on the Tasks tab — “${summary}”. It is expanded and scrolled to.`
    : `Open task ${taskId} on the Tasks tab, expanded and scrolled to.`;
}

/**
 * CAN THIS PAIR READ AN IMAGE, as far as the editor can tell — the mirror of the host's `modelCan`
 * (`extension/model-capability.ts`), over the roster the host already sent and the incapabilities
 * it already observed. The host is the authority; this exists so a chain can be drawn sighted or
 * blind while the user is still configuring it, rather than only at the moment a task needs eyes.
 *
 * UNKNOWN MEANS CAPABLE, exactly as the host has it: a model nobody has described is assumed to
 * see, because the alternative is routing work away from a model that would have handled it fine.
 */
export function canSeeImages(
  dev: BoardSnapshot['dev'] | undefined,
  profile: Profile,
  model: string,
): boolean {
  const observed = dev?.observedIncapable ?? [];
  if (
    observed.some(
      o =>
        o.profile === profile.name &&
        o.model === model &&
        o.capability === 'vision',
    )
  )
    return false;
  const listed = modelChoicesFor(dev, profile.backend).find(
    m => m.id === model,
  );
  if (!listed?.capabilities?.length) return true;
  return listed.capabilities.includes('vision');
}

/**
 * CAN ANYTHING HERE READ AN IMAGE — asked before a file is accepted, not after it is stored.
 *
 * USER RULING, 2026-09-22: "if no visual capability, forbid attachments". A refusal the person sees
 * while they are still holding the file beats an attachment that lands and is silently never looked
 * at. So the question is not "does some account own a sighted model" but "would any WORK reach
 * one": each bound lane counts if its own model can see, or if its chain reaches a hop that can.
 *
 * True when no lane is bound at all — there is nothing to judge yet, and refusing a paste on an
 * unconfigured board would be a wall in front of the first thing a person does.
 */
export function anyLaneCanSee(dev: BoardSnapshot['dev'] | undefined): boolean {
  const profiles = dev?.profiles ?? [];
  const off = new Set(dev?.disabledProfiles ?? []);
  const chains = (dev?.laneChains ?? []).filter(c => c.steps.length);
  if (!chains.length) return true;
  return chains.some(chain =>
    chain.steps.some(step => {
      if (step.off || off.has(step.profile)) return false;
      const p = profiles.find(x => x.name === step.profile);
      return !!p && canSeeImages(dev, p, step.model);
    }),
  );
}
