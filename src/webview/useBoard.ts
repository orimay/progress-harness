/**
 * Pure board vocabulary: everything every component needs to derive from a snapshot. Kept here so
 * components stay presentational — each maps these predicates into its own local `tv` variants.
 */
import {
  TrackerRootKind,
  type BoardCounts,
  type BoardSnapshot,
  type DiscoveredAccount,
  type EffortLevel,
  type ModelInfo,
  type Profile,
  type ProfileBackend,
  type TrackerRootOption,
  type WebviewIntent,
  type WorkerRole,
} from '../shared/protocol.ts';

/** The tones components paint with; each component maps these into its own tv variants. */
export type Tone = 'open' | 'active' | 'done' | 'blocked' | 'question' | 'ok' | 'warn' | 'neutral';

const NEEDED: WorkerRole[] = ['triage', 'task'];

/** All lanes ready: triage + task bound to a known, runnable profile. */
export function isReady(dev: BoardSnapshot['dev'] | undefined): boolean {
  const roles = dev?.roles ?? [];
  const names = new Set((dev?.profiles ?? []).map(p => p.name));
  return NEEDED.every(r => {
    const b = roles.find(x => x.role === r);
    return b && b.profile !== 'off' && names.has(b.profile) && backendOk(dev, b.profile);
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
};

/** Plain-language explanations for task states, shown on hover. */
export const STATE_TITLE: Record<string, string> = {
  open: 'Task ready to work, not yet picked up by a worker',
  in_progress: 'Task currently being worked on by a worker',
  done: 'Task completed and verified',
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
 * `doneToday` entirely even though the host sends it. Each figure now carries the plain-language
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
        key: 'parked',
        label: 'Waiting on you',
        hint: 'blocked by a question',
        title:
          'Tasks that cannot continue until a question on them is answered. Answer them on the Questions tab and they become ready to work again.',
        tone: 'question',
      },
      {
        key: 'doneToday',
        label: 'Finished today',
        hint: 'completed since midnight',
        title:
          'Tasks marked complete today, in this folder’s tracker. It resets at midnight — it is a sign of progress, not a total.',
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
          'Messages you sent that no triage worker has read yet. A triage worker turns each one into tasks and questions, oldest first.',
        tone: 'open',
      },
      {
        key: 'triaging',
        label: 'Being triaged',
        hint: 'a triage worker holds them',
        title:
          'Messages a triage worker is reading right now. One message at a time, so this is 0 or 1 in normal running.',
        tone: 'active',
      },
    ],
  },
];

/** What each lane is for, in the user's words — the sentence a lane row carries under its name. */
export interface LaneCopy {
  role: WorkerRole;
  label: string;
  does: string;
  title: string;
}

export const LANE_COPY: LaneCopy[] = [
  {
    role: 'task',
    label: 'Task lane',
    does: 'picks up the next ready task and works it to done',
    title:
      'The lane that does the actual work: it takes one ready task, works it, records what it verified, and returns. One worker at a time.',
  },
  {
    role: 'triage',
    label: 'Triage lane',
    does: 'reads your messages and files them as tasks and questions',
    title:
      'The lane that reads your inbox: it takes the oldest unprocessed message and turns it into tasks and questions. One message at a time.',
  },
];

/**
 * WHY A HELD LANE IS HELD, in the supervisor's own words.
 *
 * The board used to explain every `held` lane with one hardcoded sentence ("bind it to a profile
 * on the Profiles tab") — so the observed hold, which was the per-task attempt cap on a lane whose
 * profile WAS bound, was painted with a cause that had not happened. The supervisor already knows
 * why it held and logs it; `LaneState.heldReason` carries that same string to the board, and this
 * is where it becomes the explanation. The generic sentence survives only as the fallback for a
 * snapshot that carries no reason (an older host).
 */
export function heldTitle(reason?: string): string {
  return reason
    ? `This lane cannot start a worker: ${reason}. Fix that, then press Refresh board.`
    : 'This lane cannot start a worker — bind it to a profile on the Profiles tab, then press Refresh board.';
}

/** The alive/dead dot next to a worker name is a colour and nothing else — this is what it means. */
export function workerAliveTitle(alive: boolean): string {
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
  if (raw === 'in_progress') return 'active';
  if (raw === 'done' || raw === 'archived') return 'done';
  if (raw === 'questions' || raw === 'feedback' || raw === 'blocked') return 'blocked';
  return 'open';
}

/** Profile count / open-question count shown next to the tab labels. */
export function tabBadge(
  activeTab: string,
  snapshot: BoardSnapshot,
): { show: boolean; count: number; tone: 'prompt' | 'count' } {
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
  return p?.account || p?.name || '';
}

/**
 * THE PROFILES SURFACE, as data: one group per DETECTED CLI, and inside it one row per discovered
 * account. Pure so the rendering has no decisions left in it — the panel only paints these rows.
 *
 * Grouping is derived from the wire, never re-discovered: `dev.accounts` already holds only the
 * CLIs that are installed (see `enumerateAccounts`), so an absent group means an absent tool rather
 * than a UI branch. A row is `inUse` when a stored profile resolves to that account, matched BOTH
 * by the stored key and by (backend, claudeProfile) — the second clause is what makes a profile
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
          (p.claudeProfile ?? '') === (account.claudeProfile ?? '')),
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

export function defaultModelFor(
  dev: BoardSnapshot['dev'] | undefined,
  profile?: Profile,
): string | undefined {
  return profile ? modelChoicesFor(dev, profile.backend)[0]?.id : undefined;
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
  effort?: string | null,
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

// ---------- Changing a role's model / effort ----------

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
): WebviewIntent | null {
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
): WebviewIntent | null {
  const b = bindingFor(dev, role);
  if (!b || b.profile === 'off') return null;
  return {
    type: 'setRoleBinding',
    role,
    profile: b.profile,
    model: pick.model,
    ...(pick.effort ? { effort: pick.effort as EffortLevel } : {}),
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
export function rootIntent(snapshot: BoardSnapshot, dir: string): WebviewIntent | null {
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
