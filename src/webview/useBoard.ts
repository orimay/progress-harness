/**
 * Pure board vocabulary: everything every component needs to derive from a snapshot. Kept here so
 * components stay presentational — each maps these predicates into its own local `tv` variants.
 */
import {
  type ActivityKind,
  type BoardAgent,
  type BoardCounts,
  type BoardSnapshot,
  type DiscoveredAccount,
  type EffortLevel,
  type ModelInfo,
  type Profile,
  type ProfileBackend,
  TrackerRootKind,
  type TrackerRootOption,
  type WebviewIntent,
  type WorkerRole,
} from '../shared/protocol.ts';

/** The tones components paint with; each component maps these into its own tv variants. */
export type Tone = 'active' | 'blocked' | 'done' | 'neutral' | 'ok' | 'open' | 'question' | 'warn';

const NEEDED: WorkerRole[] = ['triage', 'task'];

/** All lanes ready: triage + task bound to a known, runnable profile AND a model. The model is not
 *  a detail here — a binding without one spawns nothing at all (`resolveAssignments`), so a board
 *  that called that ready would hide its own banner over a lane that never starts. */
export function isReady(dev: BoardSnapshot['dev'] | undefined): boolean {
  const roles = dev?.roles ?? [];
  const names = new Set((dev?.profiles ?? []).map(p => p.name));
  return NEEDED.every(r => {
    const b = roles.find(x => x.role === r);
    return (
      !!b && b.profile !== 'off' && !!b.model && names.has(b.profile) && backendOk(dev, b.profile)
    );
  });
}

/** Whether a profile's backend can actually run on this machine. */
export function backendOk(dev: BoardSnapshot['dev'] | undefined, profile: string): boolean {
  const p = dev?.profiles.find(x => x.name === profile);
  if (!p) return false;
  return p.backend === 'claude' || (dev?.opencodeAvailable ?? false);
}

export const STATE_LABEL: Record<string, string> = {
  in_progress: 'running',
  questions: 'parked',
  feedback: 'feedback',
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
  questions: 'Task paused waiting for a decision — answer the question to resume work',
  feedback: 'Parked for the user — feedback (a decision or an answer) is owed before it proceeds',
  blocked:
    'Task cannot proceed right now — needs another task to complete or a condition to be met',
};

/** Plain-language explanations for worker roles, shown on hover. */
export const ROLE_TITLE: Record<string, string> = {
  task: 'Works on tasks from the task queue — reads acceptance criteria, makes edits, runs verification checks',
  triage:
    'Processes unprocessed messages — turns user requests into tasks and questions, one message at a time',
  validate: 'Reviews completed work to verify it meets the requirements before marking as done',
};

/** Plain-language explanations for header/status pills, shown on hover. */
export const HEADER_PILL_TITLE: Record<string, string> = {
  tracker: 'Connected to the guide-cli tracker database',
  offline: 'Cannot reach the tracker — check that guide-cli is running',
  validate: 'Validation stage enabled — completed work will be reviewed before marking as done',
  watch: 'Automatic gate watcher active — workers spawn as work becomes available',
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
      'Every task in this folder’s tracker, newest first within each state. Open one to read its body, acceptance criteria and done-when, or capture a new one at the top.',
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
  tone: 'active' | 'done' | 'neutral' | 'open' | 'question';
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
    title: 'How the tasks in the tracker this board is pointed at are currently split up.',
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
        tone: 'neutral',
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
          'Messages a triage worker is reading right now — counted here and not under “Messages to triage”. One message at a time, so this is 0 or 1 in normal running. A triage worker can be running with this at 0: it is spawned first and checks the message out a moment later.',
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
  const byRole = Object.fromEntries(LANE_COPY.map(l => [l.role, [] as BoardAgent[]])) as Record<
    WorkerRole,
    BoardAgent[]
  >;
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

export function stateLabel(raw?: string): string {
  return STATE_LABEL[raw ?? ''] ?? raw ?? '';
}

export function stateTitle(raw?: string): string {
  return STATE_TITLE[raw ?? ''] ?? '';
}

export function stateTone(raw?: string): Tone {
  if (raw === 'in_progress' || raw === 'validating') return 'active';
  if (raw === 'done' || raw === 'archived') return 'done';
  if (raw === 'questions' || raw === 'feedback' || raw === 'blocked') return 'blocked';
  return 'open';
}

/** Profile count / open-question count shown next to the tab labels. */
export function tabBadge(
  activeTab: string,
  snapshot: BoardSnapshot,
): { show: boolean; count: number; tone: 'count' | 'prompt' } {
  if (activeTab === 'questions')
    return {
      show: snapshot.questions.length > 0,
      count: snapshot.questions.length,
      tone: 'prompt',
    };
  if (activeTab === 'profiles')
    return {
      show: (snapshot.dev?.profiles.length ?? 0) > 0,
      count: snapshot.dev?.profiles.length ?? 0,
      tone: 'count',
    };
  return { show: false, count: 0, tone: 'count' };
}

// ---------- Profiles / roles vocabulary ----------

export function bindingFor(dev: BoardSnapshot['dev'] | undefined, role: WorkerRole) {
  return dev?.roles.find(r => r.role === role);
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
}

export interface AccountGroup {
  backend: ProfileBackend;
  /** The CLI's name, e.g. "Claude Code CLI". */
  label: string;
  rows: AccountRow[];
}

export function accountGroups(dev: BoardSnapshot['dev'] | undefined): AccountGroup[] {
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
    };
    const group = groups.find(g => g.backend === account.backend);
    if (group) group.rows.push(row);
    else
      groups.push({ backend: account.backend, label: backendLabel(account.backend), rows: [row] });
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
  return n === undefined ? '' : `$${n.toLocaleString(undefined, { maximumFractionDigits: 2 })}`;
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
export function optionsFor(dev: BoardSnapshot['dev'] | undefined, role: WorkerRole): ModelInfo[] {
  const b = bindingFor(dev, role);
  const p = b ? dev?.profiles.find(x => x.name === b.profile) : undefined;
  const list = p ? modelChoicesFor(dev, p.backend) : [];
  const model = b?.model;
  if (!model) return list;
  const linedUp = list.find(m => m.id === model || sameModelId(m.id) === sameModelId(model));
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
  const chips: { label: string; title?: string; icon?: string; chipClass?: string }[] = [];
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

/** The effort a role's binding is set to, or null when unset (CLI default). */
export function effortFor(
  dev: BoardSnapshot['dev'] | undefined,
  role: WorkerRole,
): EffortLevel | null {
  const b = bindingFor(dev, role);
  return b?.effort ?? null;
}

/** True when a backend's roster came from the fallback (CLI unreachable) rather than the live CLI. */
export function fallbackChoice(
  dev: BoardSnapshot['dev'] | undefined,
  backend: ProfileBackend,
): boolean {
  return dev?.modelChoices.find(m => m.backend === backend)?.source === 'fallback';
}

// ---------- Changing a role's profile / model / effort ----------

/**
 * The `setRoleBinding` intent for pointing a role at another ACCOUNT. It carries the profile and
 * NOTHING ELSE: picking an account must never pick a model too. It used to send the first model of
 * that backend's roster (Fable, at the head of the claude list), so a switch of account silently
 * re-pointed the lane at a model nobody chose and the next worker started spending on it. With no
 * model in the frame the picker reads "select a model…" and the lane stays unrun until the user
 * picks one — see `resolveAssignments`, which refuses to spawn a modelless binding.
 */
export function profileIntent(role: WorkerRole, profile: string): WebviewIntent {
  return { type: 'setRoleBinding', role, profile };
}

/**
 * The `setRoleBinding` intent for pointing a role at another MODEL, or null when the role has no
 * profile bound (nothing to retarget). It lives here because two places change the same binding
 * now — the Profiles tab and the Board's next-worker control — and they must build the identical
 * frame: the new model has its OWN effort levels, so the currently bound level is carried over
 * only when the new model offers it, never left set to a level that model would reject.
 */
export function modelIntent(
  dev: BoardSnapshot['dev'] | undefined,
  role: WorkerRole,
  model: string,
): null | WebviewIntent {
  const b = bindingFor(dev, role);
  if (!b || b.profile === 'off') return null;
  const levels = optionsFor(dev, role).find(m => m.id === model)?.effortLevels ?? [];
  const keep = b.effort && levels.includes(b.effort) ? b.effort : undefined;
  return {
    type: 'setRoleBinding',
    role,
    profile: b.profile,
    model,
    ...(keep ? { effort: keep } : {}),
  };
}

/**
 * The `setRoleBinding` intent for picking an EFFORT level, or null when the role is unbound. The
 * model rides along so the write stays atomic right after a model change (the snapshot has not
 * come back yet when the level is clicked). `''` is the "cli default" choice: the frame then
 * carries no effort at all, so the CLI decides.
 */
export function effortIntent(
  dev: BoardSnapshot['dev'] | undefined,
  role: WorkerRole,
  pick: { model: string; effort: string },
): null | WebviewIntent {
  const b = bindingFor(dev, role);
  if (!b || b.profile === 'off') return null;
  return {
    type: 'setRoleBinding',
    role,
    profile: b.profile,
    model: pick.model,
    ...(pick.effort ? { effort: pick.effort } : {}),
  };
}

/* ------------------------------------------------------------------ tracker root picker ------ */

/**
 * The root picker's vocabulary, kept here (and not in the component) for two reasons: it is what a
 * test can assert without mounting anything, and a wholesale UI redesign of the board can restyle
 * the rows without re-deriving what a row MEANS.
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
export function rootTrackerChip(o: TrackerRootOption): { label: string; title: string } {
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

/** The dropdown's options, in the order the host enumerated them (current, parents up, children
 *  down). Each row names the folder, where it is, and whether it has a tracker. */
export function rootOptions(snapshot: BoardSnapshot): {
  value: string;
  label: string;
  detail: string;
  badges: { label: string; title: string; chipClass: string }[];
}[] {
  return (snapshot.roots ?? []).map(o => {
    const chip = rootTrackerChip(o);
    return {
      value: o.dir,
      label: o.label,
      detail: o.rel === '.' ? o.dir : `${o.rel} — ${o.dir}`,
      badges: [
        {
          label: rootWhere(o),
          title: rootWhereTitle(o),
          chipClass:
            o.kind === TrackerRootKind.current
              ? 'text-sky-300 border-sky-500/40'
              : 'text-zinc-300 border-zinc-700',
        },
        {
          label: chip.label,
          title: chip.title,
          chipClass: o.hasTracker
            ? 'text-emerald-300 border-emerald-500/40'
            : 'text-amber-300 border-amber-500/40',
        },
      ],
    };
  });
}

/**
 * The `setTrackerRoot` frame, or null when there is nothing to do. Re-picking the folder the board
 * is already on is null on purpose: the host would tear the live subscription down and rebuild it
 * against the same folder, which reads as the board blinking for no reason.
 */
export function rootIntent(snapshot: BoardSnapshot, dir: string): null | WebviewIntent {
  if (!dir || dir === snapshot.root) return null;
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

/** The account/profile dropdown on a role row. `role` is the painted role label, e.g. "Triage". */
export function profileSelectLabel(role: string): string {
  return `Account that runs ${role} work`;
}

export function profileSelectTitle(role: string): string {
  return `Which signed-in account runs ${role} work — or “off”, to leave ${role} work unrun. Accounts are detected from the CLIs on this machine and listed below.`;
}

/**
 * An acceptance criterion is NUMBERED, not ticked. The list used to paint a bare `☐` in front of
 * every line, which reads as a checkbox that ought to be clickable and is not: ACs are closed by
 * a worker from the command line, one at a time, by this number.
 */
export function acLabel(index: number): string {
  return `AC ${index + 1}`;
}

export function acTitle(index: number, total: number): string {
  return `Acceptance criterion ${index + 1} of ${total}. Each one is closed on its own, with its own evidence — this number is how a worker closes it.`;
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

export const ATTACHMENT_UNDESCRIBED_TITLE =
  'Nobody has opened this file and written down what is in it yet, so there is nothing to read here — only the file itself. The first agent to open it is asked to record what it saw, and that description then shows in this spot for everyone after.';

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
    title: 'The harness itself: your pause and resume, and the folder the board is pointed at.',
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
export function runningFor(startedAt: string | undefined, now = Date.now()): string {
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

/** The link on a worker row and on a feed line. Says where it goes BEFORE it is clicked. */
export function taskLinkTitle(taskId: string, summary?: string): string {
  return summary
    ? `Open task ${taskId} on the Tasks tab — “${summary}”. It is expanded and scrolled to.`
    : `Open task ${taskId} on the Tasks tab, expanded and scrolled to.`;
}
