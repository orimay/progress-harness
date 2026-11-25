import type { BoardDelta } from './board-delta.ts';
/**
 * Message protocol between the VSCode webview (Vue dashboard) and the extension host.
 *
 * The webview is a sandboxed iframe: it cannot import the shared progress-guide engine or touch
 * SurrealDB — everything crosses this typed channel. The extension host owns the harness loop,
 * the gate decisions, the LLM driver, and all tracker reads/writes; the webview only renders and
 * sends intents.
 *
 * All frames are `{ type, ... }` discriminated unions. Host -> webview are "push" snapshots;
 * webview -> host are "intent" requests. The snapshot rollups are the only way state flows down,
 * so the UI can render from a single reactive source.
 */

/** The board events a VS Code notification can be switched on for (`extension/notifications.ts`). */
export const NotificationKind = {
  allTasksDone: 'allTasksDone',
  responses: 'responses',
  questions: 'questions',
} as const;
export type NotificationKind = (typeof NotificationKind)[keyof typeof NotificationKind];

/** One switch per kind; `true` = notify. */
export type NotificationSettings = Record<NotificationKind, boolean>;

/** Where a claude worker's skill comes from: the CLI itself, the account's claude.ai sync
 *  (`anthropic-skills:*`), the account's own skills folder, or the project's `.claude/skills`. */
export type SkillOrigin = 'built-in' | 'claude.ai' | 'account' | 'project';

/** A skill agents can be given; `from` says who offers it (`claude`, `opencode`). */
export interface SkillEntry {
  /** The claude profiles (`Profile.name`) whose workers see it. */
  accounts: string[];
  /** Who wrote it; empty when nothing on disk says. */
  author: string;
  description: string;
  from: string[];
  /** Its SKILL.md, when any copy's file is known; what the tag hash and a worker's read use. */
  location?: string;
  name: string;
  /** Where claude workers get it from; empty for a skill only opencode offers. */
  origins: SkillOrigin[];
  /** `workspace` when it lives in the folder's own skill folder, else `global`. */
  scope: 'global' | 'workspace';
}

/** An installed claude plugin; `hooks` warns that switching it on hooks every agent's turns. */
export interface PluginEntry {
  description: string;
  hooks: boolean;
  id: string;
  skills: string[];
}

/** What spawned agents may use, and what the user switched; skills are the folder at `root`'s. */
export interface AgentExtras {
  plugins: PluginEntry[];
  pluginsOn: string[];
  /** The folder whose skills these are — the one the board shows. */
  root: string;
  /** True while a reload is reading the machine. */
  scanning: boolean;
  skills: SkillEntry[];
  /** Skills switched off for agents run in `root`. */
  skillsOff: string[];
}

/** Worker roles a profile can be bound to, and the lanes the dashboard can spawn. */
export type WorkerRole = 'task' | 'triage' | 'validate';

/**
 * Every lane that owns a chain of accounts: the worker lanes plus the JUDGE — the model call the
 * supervisor makes to rule on a silent or exited worker (`judgeFor` in `index.ts`). User ask,
 * 2026-09-26: "Judge should have own lane … so that we could assign cheap agent". And the MCP
 * brokers (`mcp-hub.ts`), which answer workers' requests to external services. Neither spawns a
 * worker, so neither is a `WorkerRole` and neither appears where worker lanes are iterated.
 */
export type LaneRole = WorkerRole | 'judge' | 'mcp';

/** One account of the `mcp` lane as workers and the board see it (`extension/mcp-hub.ts`). */
export interface McpAccount {
  profile: string;
  /** Connected services, last seen; `undefined` = never listed. */
  services?: string[];
  /** Epoch ms its hold ends, when every step on it is out of tokens. */
  heldUntil?: number;
  /** Services that need the user to reconnect them on this account. */
  needsAuth?: string[];
  /** What each service is for, in the MCP agent's words. */
  about?: Record<string, string>;
  /** The account itself answered as signed out. */
  signedOut?: boolean;
}

/**
 * How hard a model should think, in the level names the BACKEND itself reports — never a fixed
 * union: Claude Code calls these `--effort` levels (`low`…`max`, per model), while opencode calls
 * them model `variants` and every model reports its own set (`minimal`, `thinking`, `none`, …).
 * A level is only ever offered when the model reported it (see `ModelInfo.effortLevels`).
 */
export type EffortLevel = string;

/** What engine the profile's workers run through: an agent backend's id (`backends/`). */
export type ProfileBackend = string;

/** One agent CLI the extension knows, as the panel needs it. */
export interface BackendView {
  id: ProfileBackend;
  /** How the panel names the CLI. */
  label: string;
  /** Where its binary resolved; null when it is not on this machine. */
  path: null | string;
  /** Whether the panel can add accounts to it (and sign them in). */
  addsAccounts: boolean;
}

/**
 * A provider account this extension may run workers as, through its backend's installed CLI and
 * that CLI's own sign-in. No secrets are stored by the extension.
 */
export interface Profile {
  /**
   * The account's stable id (`claude:default`, `claude:<config-dir-name>`, `opencode`), DERIVED
   * from the account — never typed by the user. It stays the join key for `RoleBinding.profile` and
   * `progressHarness.activeProfile`, which is exactly why it is the id and not the email: an email
   * is a label that can change, and a binding pointing at a renamed key would stop resolving.
   * Profiles stored before profiles were account-bound keep whatever name they were given (see
   * `adoptStoredProfile`).
   */
  name: string;
  backend: ProfileBackend;
  /** The config directory holding this account's sign-in, for a CLI that keeps one account per
   *  directory (`''` = the CLI's own default config). Stored as `claudeConfigDir` before it was
   *  backend-neutral; `loadProfiles` reads either. */
  configDir?: string;
  /** Model ids this profile offers to the per-role pickers. Empty = the CLI's live roster, which is
   *  the normal case now: model and effort are per-lane settings, not part of profile identity. */
  models: string[];
  /** The account identity this profile runs as, as the CLI reports it. Display only — `name` and
   *  `configDir` are what resolve and run. */
  account?: string;
}

/**
 * One account this machine can run workers as, discovered — not configured. The Profiles surface is
 * built entirely out of these: one group per DETECTED CLI, one row per account inside it.
 *
 * Backends report different things and this type does not flatten the difference: one may carry
 * a real user identity (email) per config directory, another a single sign-in with no user at all.
 * `detail` is where the row came from, in plain words, and it is what the row's tooltip says.
 */
export interface DiscoveredAccount {
  backend: ProfileBackend;
  /** Stable id; also the `Profile.name` a profile made from this account is stored under. */
  id: string;
  /** The account's own identity as the CLI reports it (an email for claude). */
  label: string;
  /** Where this account came from, in the user's words — shown as the row's tooltip. */
  detail: string;
  /** The config directory to run as (`''` = the CLI's own default), for a CLI that keeps one
   *  account per directory. */
  configDir?: string;
  /**
   * WHETHER THE ACCOUNT IS ACTUALLY SIGNED IN, as its CLI answers it (`claude auth status`), not as
   * its config file implies. `undefined` = not asked yet; `unknown` = asked and could not be told.
   *
   * `label` and `detail` are read off `.claude.json`, which keeps an identity across a logout — so
   * a logged-out account read as a working one, was bindable to a lane, and every run under it came
   * back `Not logged in · Please run /login` with nothing on the board to say why (2026-09-21).
   */
  auth?: 'in' | 'out' | 'unknown';
  /** Why `auth` is `unknown` — for the row's tooltip. Never set for in/out. */
  authWhy?: string;
  /** The signed-out alert was dismissed for this sign-out; cleared when the account signs back in. */
  alertDismissed?: boolean;
}

/** LEGACY, read once and never written: `progressHarness.roles`, the single binding a lane had
 *  before `LaneChain` gave it a whole ordered list. Kept only so `migrateLaneChains` can read what
 *  is already in the user's settings. */
export interface RoleBinding {
  role: WorkerRole;
  profile: string;
  model?: string;
  /** Effort level for this stage's workers (claude `--effort <level>`, opencode `--variant
   *  <level>`); unset = the CLI's default. Only ever one of the bound model's own levels. */
  effort?: EffortLevel;
}

/**
 * ── ONE LANE'S ORDERED PREFERENCE, AS THE USER WROTE IT ─────────────────────────────────────────
 *
 * USER RULING, 2026-09-24: "each lane should have its own set of profile/model fallbacks … Triage
 * lane: work/sonnet-5, personal/sonnet-5, opencode/big-pickle, opencode/muse-spark-1.3. Of course,
 * via a nice UI. Then we don't need complex fallback editor. And we can disable profiles or these
 * rows individually, just causing them to fallback rather than disappear."
 *
 * So a lane is a LIST, not a binding plus a graph of rules keyed by (profile, model) that every
 * lane shared. The graph could not express "triage prefers personal, task prefers work" without two
 * rules that contradicted each other, and it could not be read off the screen either — the row a
 * lane would actually run was three lookups away from the row the lane was bound to.
 *
 * Step 0 is what the lane runs. Every later step is what runs when the one above it cannot: capped,
 * switched off at the account, switched off at the step, signed out, refused by the CLI, or unable
 * to do what the work needs. The walk is `pickFor` in `extension/session-limit.ts`, and it is the
 * same walk for all of those reasons because they are the same shape of problem.
 *
 * AN EMPTY CHAIN IS A LANE LEFT UNRUN — what `profile: 'off'` used to say on a `RoleBinding`.
 *
 * NO STEP MAY LACK A MODEL. User ruling, 2026-09-24: "Must be no preselected model on account, user
 * must always pick manually, then it is saved." A stored step with no model is dropped as it is
 * read (`loadLaneChains`) rather than filled in from a roster's head, which is how three lanes once
 * came to spend on a model nobody picked.
 */
export interface LaneStep {
  /** The account to run — a `Profile.name`. */
  profile: string;
  /** The model to run on it. Always explicit: the two CLIs share no model ids, so nothing is ever
   *  guessed from a backend's roster. */
  model: string;
  /** Effort for this step's runs (claude `--effort`, opencode `--variant`); unset = CLI default. */
  effort?: EffortLevel;
  /**
   * The user switched THIS STEP off — the per-row twin of `progressHarness.disabledProfiles`, which
   * switches a whole account off everywhere. Both are stepped over and neither deletes anything:
   * "we can disable profiles or these rows individually, just causing them to fallback rather than
   * disappear."
   */
  off?: boolean;
}

/** One lane's chain, in preference order. */
export interface LaneChain {
  role: LaneRole;
  steps: LaneStep[];
}

/**
 * LEGACY, read once by `migrateLaneChains` and never written again: `progressHarness.fallbacks`,
 * the graph of stand-in rules that `LaneChain` replaced with one ordered list per lane. The history
 * below is why the graph existed and is kept because every rule it describes is still honoured —
 * as steps, after the migration walks it.
 *
 * WHAT RUNS INSTEAD WHEN A PROFILE+MODEL IS CAPPED — one rule, written by the user.
 *
 * USER RULING, 2026-09-22: "We also want to be able to fallback to another profile in such case,
 * if specified and allowed to be fallen back to", and: "keep in mind, that we have Claude and
 * OpenCode, and they don't share models, so each profile/model may have a corresponding fallback."
 *
 * So a rule is keyed by profile AND model, not by profile alone: `claude-opus-5` on a capped Claude
 * account has no counterpart on the opencode roster, and a stand-in chosen by profile would run
 * whatever that CLI happens to list first. The rule is the WHOLE permission — user ruling,
 * 2026-09-22: "we don't care which profile it switches to […] we don't need a confirmation, as we
 * sort of give it when we set up the fallbacks." An earlier second list of consenting accounts
 * (`fallbackTargets`) is gone; `progressHarness.disabledProfiles` replaced it with the opposite
 * gesture, a switch that takes an account out of every chain at once.
 *
 * A chain is walked for a REASON, and there are two: the account is out of budget, or its model
 * cannot do what the work needs — reading an image, above all (`opencode/big-pickle` reports no
 * vision). Both follow these same rules in the same order.
 *
 * These live in `progressHarness.fallbacks`, NOT on `Profile`: profiles are derived from discovered
 * accounts and rewritten wholesale by "Use this account" (`useAccount` in `profiles.ts`), so a
 * policy field stored there is one click from being wiped.
 */
export interface FallbackRule {
  /** The capped profile this rule covers (a `Profile.name`). */
  from: string;
  /** The capped model. Omitted = every model of `from` that has no rule of its own. */
  fromModel?: string;
  /** The profile to run instead (a `Profile.name`); it must also be a permitted target. */
  to: string;
  /**
   * The model to run on `to`. Required whenever the backends differ, and refused rather than
   * guessed when it is missing — the two CLIs share no model ids, so a stand-in with no model named
   * would start spending on a model nobody picked (the same rule as a role binding with no model).
   */
  toModel?: string;
  /** Effort for the stand-in run; unset = the CLI's default. */
  effort?: EffortLevel;
}

/** One selectable model with what the CLI reported about it (or our annotated fallback). */
export interface ModelInfo {
  id: string;
  /** Human name if the CLI reports one (e.g. "Claude Sonnet 4.5"). */
  label?: string;
  provider?: string;
  /** e.g. "tool use", "vision", "extended thinking", "computer use". */
  capabilities?: string[];
  /** Context window in tokens. */
  contextWindow?: number;
  /** Max output tokens. */
  maxOutput?: number;
  /** USD per 1M tokens. */
  pricing?: { input?: number; output?: number };
  /** False when the CLI lists the model but says it cannot be used right now (e.g. "Update to
   *  2.1.255+ to use Fable 5.1"). Such a row is shown, and shown as unpickable — never hidden. */
  available?: boolean;
  /** The CLI's own one-line word about this model (why it is unavailable, what it is for). */
  note?: string;
  /** Effort/reasoning levels the CLI reports FOR THIS MODEL (Claude Code's `supportedEffortLevels`,
   *  opencode's `variants`). Absent/empty = this backend reports no effort support for it, and the
   *  dashboard then offers no selector rather than a setting that would do nothing. */
  effortLevels?: EffortLevel[];
}

/**
 * A CAPABILITY A MODEL DENIED HAVING, in its own words, during a run — user ruling, 2026-09-22:
 * "if model says its incapable, remember." It outranks the roster's claim, because a manifest is a
 * claim and a run is evidence, and it is cleared only by hand (`forgetIncapability`).
 */
export interface ObservedIncapability {
  profile: string;
  model: string;
  capability: 'vision';
  /** ISO timestamp of the first telling. */
  at: string;
  /** The sentence it said it in, so the user can judge the host's reading of it. */
  evidence?: string;
}

/** Models offered by one backend we actually profiled, plus where they came from. */
export interface ModelChoice {
  backend: ProfileBackend;
  /** `cli` = read from the installed CLI just now; `fallback` = CLI unreachable, showing its last list or none. */
  source: 'cli' | 'fallback';
  /** Exactly where this roster came from, in the user's words — shown on the dashboard so nobody
   *  has to guess whether they are looking at live models or an old list. */
  sourceNote: string;
  models: ModelInfo[];
}

/**
 * Where a selectable tracker root sits relative to the folder the window is open on. The three
 * groups the picker shows, and the only three it shows: the current folder itself, an ancestor
 * that holds a tracker, a descendant that holds one.
 */
export const TrackerRootKind = {
  /** The folder this window is open on. Offered whether or not it holds a `.guide/`. */
  current: 'current',
  /** An ancestor folder that already holds a `.guide/`. */
  parent: 'parent',
  /** A descendant folder that already holds a `.guide/`. */
  child: 'child',
} as const;
export type TrackerRootKind = (typeof TrackerRootKind)[keyof typeof TrackerRootKind];

/** One folder the board can be pointed at. Enumerated by the host; picked in the webview. */
export interface TrackerRootOption {
  /** Absolute path of the folder. This is the value the `setTrackerRoot` intent carries. */
  dir: string;
  kind: TrackerRootKind;
  /** Levels between this folder and the current one (0 for the current folder). Sort key. */
  distance: number;
  /** Whether the folder already holds a `.guide/`. False is a legal, selectable state: the board
   *  is then simply empty, and a tracker appears only when the user adds a task there. */
  hasTracker: boolean;
  /** The folder's own name, for the row's title. */
  label: string;
  /** Path relative to the current folder (`.` for it), so a row says WHERE it is, not just what
   *  it is called — two `packages/x/.guide` siblings are otherwise indistinguishable. */
  rel: string;
}

/** One open folder tab, in tab order. Every tab is a running folder, not just the active one. */
export interface FolderTab {
  /** Absolute path of the folder — the tooltip, and the value the tab intents carry. */
  root: string;
  /** What the tab reads: the user's name for it, else the folder's own name. */
  name: string;
  /** True when `name` is the user's own, so a rename field can offer "reset". */
  renamed: boolean;
  /** Opened from a "worker still running in <folder>" offer and not pinned yet — VS Code's preview
   *  tab: its name is italic until a double-click pins it. */
  preview: boolean;
  active: boolean;
  /** Whether a worker is running in this folder right now. */
  working: boolean;
  /** Whether one of this folder's lanes is under supervision (`Snapshot.supervised` there). */
  supervised: boolean;
  /** Whether this folder's lanes run: `paused` by the user (blue dot), `stopped` with no live
   *  session (red dot). Absent reads as running. */
  state?: 'paused' | 'running' | 'stopped';
  /** Open questions for the user in this folder. Null until the folder has been read once (or
   *  when it has no tracker to read). */
  questions: null | number;
  /** Answers to the user waiting to be read in this folder (the Answers tab's count). Null when
   *  `questions` is. */
  answers: null | number;
  /** How many tasks stand open, active and validating in this folder — the Flow tab's main stops,
   *  kept fresh in the background too (msg:mqleovkkk8px95934opb). Null until read; absent in
   *  callers that never read it. */
  flow?: null | { open: number; active: number; validating: number };
  /** Why this folder's lanes are not starting — another window holds the folder, or a lane failed
   *  to start — so a tab in the background does not sit silent (msg:fk2xfmwv61jln43g7j0o). */
  blocked?: string;
  /** The view tab (board, tasks, …) this folder was last on, kept across a window reload. Absent
   *  until the user moves off the board in it. */
  view?: string;
  /** The task a link opened in this folder, by short id — reopened with its view tab. */
  task?: string;
}

/**
 * One file pasted into the capture box and travelling WITH the new task. The bytes cross this
 * channel base64 (postMessage carries JSON), and the host puts them in the tracker DATABASE —
 * user ruling `q9ia45k`: not a loose file on disk, not a data URI buried in the task text.
 */
export interface CaptureAttachment {
  /** Display name. The clipboard rarely names a screenshot, so the box mints `clipboard-1.png`. */
  name: string;
  /** MIME type as the clipboard reported it (`image/png`, `image/jpeg`, …). */
  mime: string;
  /** The file itself, base64, WITHOUT the `data:` prefix. */
  data: string;
}

/** Webview -> host intents (user actions from the dashboard), WITHOUT the envelope. */
/**
 * "ATTACH MY EDITOR SELECTION TO THIS" — set by the webview only while the window's selection
 * toggle is on (off by default, never persisted). The host appends the last text-editor selection
 * (path, line range, text) to the words the intent carries; see `extension/editor-selection.ts`.
 * Absent means exactly the behaviour from before the toggle existed.
 */
export interface SelectionFlag {
  withSelection?: boolean;
}

/** What the toggle is shown of the host's current selection: its name and size, never its text. */
export interface EditorSelectionView {
  /** `src/a.ts:10-20` */
  label: string;
  lines: number;
}

export type WebviewIntentBody =
  | { type: 'acknowledgeNote'; noteId: string }
  /**
   * The USER's side of a parked finding (`BoardFinding`): approve sends it into triage, dismiss
   * takes it out of the queue for good (kept for the record). Both go through the tracker's
   * `findings` page with `fromUser`, as do the two settings below it.
   */
  | { type: 'approveFinding'; findingId: string }
  | { type: 'dismissFinding'; findingId: string }
  /** Takes an approval back while triage has not got the finding yet: it waits again. */
  | { type: 'disapproveFinding'; findingId: string }
  /** On hold: not waiting, not queued for triage, not dismissed — until released or decided. */
  | { type: 'holdFinding'; findingId: string }
  | { type: 'unholdFinding'; findingId: string }
  /** Rewrites an undecided finding's text and sets the user's context on it ("" clears it). */
  | { type: 'editFinding'; findingId: string; text: string; note: string }
  /** Autoaccept on: a finding a worker parks goes straight to triage, no approval asked. */
  | { type: 'setFindingAutoaccept'; on: boolean }
  /** The standing capture policy triage is shown for every finding. Empty clears it. */
  | { type: 'setFindingPolicy'; policy: string }
  /**
   * The USER's hands on an untriaged message from the Tasks view, through the tracker's `inbox`
   * page: rewrite it (refused while triage holds it), take it over from triage (also stops the
   * triage worker on it), or send a taken-over one back to triage.
   */
  | {
      type: 'editMessage';
      messageId: string;
      text: string;
      /** Also send a taken-over message back to triage, in the same write. */
      release?: boolean;
    }
  | { type: 'takeOverMessage'; messageId: string }
  | { type: 'releaseMessage'; messageId: string }
  /**
   * The USER throws an untriaged message away — removed from the triage queue for good, and
   * unlinked from any task that names it. Modal like `discardTask`: the host asks first and sends
   * the page's `"confirm":true` only once that is confirmed. Refused while triage holds it.
   */
  | { type: 'deleteMessage'; messageId: string }
  /**
   * The USER adds context to a task from the dashboard — the mid-flight half of it especially:
   * a task nobody has started reads its notes when it is dispatched, and a task somebody IS
   * executing gets the note pushed into the running worker (see `StepState.fromUser` in the
   * tracker's `step.ts`, which is what makes the notice fire for a caller that is not a lane).
   */
  | { type: 'addAccount'; backend: ProfileBackend }
  | ({
      type: 'addTaskContext';
      taskId: string;
      note: string;
      /** Files picked, pasted or dropped into the context box; the host hangs them on the task. */
      attachments?: CaptureAttachment[];
    } & SelectionFlag)
  /**
   * The USER rewrites or removes one context note on a task, addressed by the `dx……` handle
   * (`BoardTask.notes[].id`) — the tracker's `correct-note` and `delete-note` pages. A remove is
   * modal: the host asks first and sends `"confirm":true` only once that is confirmed.
   */
  | { type: 'correctTaskNote'; taskId: string; noteId: string; text: string }
  | { type: 'deleteTaskNote'; taskId: string; noteId: string }
  | { type: 'boot' }
  | ({
      type: 'createTask';
      ask: string;
      verify?: string;
      summary?: string;
      /** The folder the words were typed in. The host files them there even after a tab switch. */
      root?: string;
      /** Images pasted into the capture box. Absent/empty on an ordinary typed task. */
      attachments?: CaptureAttachment[];
    } & SelectionFlag)
  /**
   * "LOOK AGAIN" for ONE lane — the board's reach to that lane's supervisor `retry()`, which drops
   * the wait a fruitless streak has earned and re-selects.
   *
   * It no longer rescues a latch: the attempt cap that latched is gone (2026-09-20), and a lane
   * that gets nowhere now backs off and returns by itself. What it is for is SKIPPING THAT WAIT
   * once the user has fixed the cause — up to five minutes at the ceiling — because every other
   * path to `retry()` is off the board: the resume half of the pause switch, the
   * `progress-harness.run` palette command, a settings change, a tracker reconnect.
   *
   * NOT folded into `resubscribe`: that is the reader asking to be re-baselined and the store sends
   * it by itself whenever a patch lands on the wrong version, which would turn every dropped frame
   * into a fresh round of spawn attempts. This one is only ever a press.
   */
  | { type: 'deleteProfile'; name: string }
  /**
   * THE USER THROWS A TASK AWAY — work they do not want done, off the board in one press.
   *
   * USER RULING, 2026-09-21 (task ldc6lx9zrguiyvkbdo3i): asked whether the capture door should
   * auto-skip a word-for-word repeat, the answer was no — "if you inserted same log twice, your
   * fault. better just make it so that we can discard a task". Guessing which duplicate meant
   * nothing is the tracker's job to stop doing (see `captureMessage`); throwing away the work item
   * a duplicate produced is the user's, and until this intent there was no way for them to do it —
   * the board could file a task, move it and add context to it, and nothing else.
   *
   * Routed through the `state` page with `"to":"archive"`, the SAME page an agent would use, so
   * there is one meaning of "off the live board" and not two. Never a delete: the row, its work
   * log and its messages are kept, and an agent can set it back to `open`.
   */
  | { type: 'discardTask'; taskId: string }
  /**
   * THE USER WAKES A DEFERRED TASK — its deferral is dropped (the `defer` page's `"clear":true`)
   * and the lanes look again, so it is served now instead of at its time or condition.
   */
  | { type: 'wakeTask'; taskId: string }
  /**
   * THE USER HAS SOMETHING MORE URGENT — this task takes over from whatever is running. The host
   * asks first, then runs the `interrupt` page (or `start` when nothing is running): the running
   * task goes back to `open` with its work log kept, the task lane stops its worker, and the next
   * worker is spawned on this one.
   */
  | { type: 'takeOverTask'; taskId: string }
  /**
   * THE USER MOVES A TASK, OR A MESSAGE, TO ANOTHER FOLDER — and everything linked to it goes along
   * (the `move-folder` page). The host asks which folder, shows what would move, and moves only
   * once that is confirmed.
   */
  | { type: 'moveTaskToFolder'; taskId: string }
  | { type: 'moveMessageToFolder'; messageId: string }
  /**
   * THE USER MARKS A TASK FINISHED — their own ruling, not a worker's claim.
   *
   * The two gestures the design proto makes the PRIMARY per-row move are Done and Postpone (its
   * list even teaches them: "swipe a task right to finish, left to postpone"), and the board had
   * neither: it could file work, reorder it, annotate it and throw it away, and that was all. A
   * reader who had just done a piece of work themselves had no way to say so.
   *
   * Routed through the `state` page with `"to":"done"` AND `"fromUser":true` — the second half is
   * load-bearing. Bare `"to":"done"` is still refused for everyone (it redirects to
   * `{"page":"complete"}`, which runs a check and demands a stated `checked`/`result` per
   * criterion), because a worker's own word is not a verdict. The user's word IS: they are who the
   * criteria were written for. The tracker records the difference rather than hiding it — the
   * completion carries no executed check and no per-AC verification, and says so on the task.
   *
   * Modal, like `discardTask`: the host asks "are you sure" before the move lands. USER RULING
   * 2026-09-24 — every task button confirms; an accidental done stamps a task finished nothing
   * checked, and that is not a bill a later click pays for.
   */
  | { type: 'finishTask'; taskId: string }
  /**
   * THE USER ASKS SOMETHING BACK — one more turn on a note Claude has already answered, sent from
   * the note itself on the Answers tab.
   *
   * USER, 2026-09-22 (msg:u0x00pgrrjj6g1wvtl6j): _"Harness 'Answers for you' has responses from
   * LLM, but there's no way for me to ask followup questions (or trigger a task from there, if LLM
   * sees my response leads to it)"_. The board could show an answer and take it off the screen, and
   * that was the whole of what a reader could do with one — a reply had to be typed into the Tasks
   * tab's capture box, where nothing said which answer it was about.
   *
   * Routed through `capture-message`, the SAME door `createTask` uses, and that is what serves both
   * halves of the ask: the words land in the TRIAGE queue, and triage is what decides whether they
   * are a question to answer with another note or work to file as a task. The host composes the
   * note's own context into the words after the user's (see `followUpWords`), so the message can be
   * read without opening the note it came from.
   *
   * It does NOT acknowledge the note. Asking something back is not being done with the answer, and
   * the row stays on the board until the reader says so.
   */
  | ({ type: 'followUpNote'; noteId: string; ask: string } & SelectionFlag)
  /**
   * The USER changes where a task sits in the queue, by naming the task it should land NEXT TO —
   * never an absolute rank. The webview sends the neighbour because the ANCHOR is what the reader
   * acted on ("above this one"), and the tracker's ranks are midpoints nobody should have to know.
   * Exactly one of `before`/`after` is set. Routed through the `prioritize` step page, so a move
   * also gives the anchor a mark if it had none — see `prioritizeTask`.
   */
  /**
   * "SHOW ME THIS FILE" — one attachment's BYTES, asked for by id, so the card can paint the
   * image or play the video instead of naming it.
   *
   * A separate intent rather than a field on the snapshot, and that is the whole point: the board
   * snapshot carries every attachment's name, kind and size but never its `data` (`board-read.ts`
   * reads `SELECT * OMIT data`), because one stored file runs to 12 MB and the snapshot is re-sent
   * on every tracker change. The bytes travel ONCE, for the file a reader actually opened a card
   * to look at, and the answer is the `attachment` frame below.
   */
  /**
   * "SHOW ME WHAT HAPPENED BEFORE THIS WINDOW OPENED" — one page of activity FURTHER INTO THE PAST
   * than the reader already has, asked for by the dialog's scroll loader.
   *
   * A separate intent rather than a bigger `BoardSnapshot.activity`, and that is the whole point:
   * the snapshot is re-sent on every tracker change and its feed is the SESSION's (see
   * `extension/activity.ts` — it starts empty when the window opens and holds 300 lines at most).
   * History is read from the tracker's own `work_log`, which is the durable record those lines were
   * written to, and it travels only when a reader has actually opened the dialog and scrolled.
   *
   * `before` is the ISO stamp of the OLDEST line the reader already has; the answer holds only
   * lines strictly older than it. Omitted on the first page, which asks for the newest history
   * there is. The answer is the `activityHistory` frame below.
   */
  | { type: 'loadActivityHistory'; before?: string; limit?: number }
  | { type: 'loadAttachment'; attachmentId: string }
  /** A click on an inline image or video: open it full size in the editor area. `path` = a local
   *  image a question named; `src` = the `data:` URL the board is already painting. */
  | { type: 'openInEditor'; name: string; path?: string; src?: string }
  /** The All tasks tab opened, or the live set changed under it: one page of done tasks from
   *  `offset` (default 0) — archived ones too when `archived` is set, which only the user's opt-in
   *  does — answered by the `finishedTasks` frame below. `root`: the folder asked for, read and
   *  echoed even when the host has switched since. */
  | { type: 'loadFinishedTasks'; archived?: boolean; offset?: number; root?: string }
  /** A link landed on a task the snapshot does not carry (done or archived): that ONE task, in
   *  full, answered by the `task` frame below. */
  | { type: 'loadTask'; taskId: string }
  /** The Guidance tab opened: every entry of the tracker's topic index, answered by the `guidance`
   *  frame below. */
  | { type: 'loadGuidance' }
  /** The Recipes tab opened: every stored recipe the folder sees, answered by the `recipes` frame. */
  | { type: 'loadRecipes' }
  /** Pin or unpin one recipe: a pinned one refuses automatic revisions. Answered by `recipes`. */
  | { type: 'pinRecipe'; op: string; scope: string; pinned: boolean }
  /** Write an older version's body back as a new version. Answered by `recipes`. */
  | { type: 'revertRecipe'; op: string; scope: string; version: number }
  /** A new body, adopted only when `probe` (argv run in a copy of the folder) passes its trial.
   *  A failed or refused trial fails the intent with its reason. Answered by `recipes`. */
  | { type: 'editRecipe'; op: string; scope: string; body: unknown; probe: string[] }
  | { type: 'askRecipeChange'; op: string; scope: string; words: string }
  /** The activity feed wants the latest automatic recipe revisions. Answered by `autoRevisions`. */
  | { type: 'loadAutoRevisions' }
  /** The board wants every queued slow check (live and lately settled). Answered by `slowChecks`. */
  | { type: 'loadSlowChecks' }
  /** The board wants every live check run in the stuck control folder. Answered by `liveRuns`. */
  | { type: 'loadLiveRuns' }
  /** Write `overrule` / `stop` for one live check run; answered by a fresh `liveRuns`. */
  | { type: 'controlLiveRun'; pid: number; word: 'overrule' | 'stop' }
  /** The user's own words, filed as a guidance message: triage splits them into index entries
   *  (tag, title, rule) itself. Shows up in `inbox` with `guidance` until it is filed. `scope` =
   *  the scope tags the user picked (`all-work`, `question`, `lane/*`), added to every entry.
   *  `agentPlaces` = the user left placement to the agent: triage is shown how every placement
   *  works and tags each entry itself. */
  | { type: 'addGuidance'; text: string; scope?: string[]; agentPlaces?: true }
  /** Remove one index entry by its short id. Answered by a fresh `guidance` frame. */
  | { type: 'removeGuidance'; entryId: string }
  /** Replace every entry split from guidance message `messageId` by triaging the adjusted `text`
   *  as new guidance. Answered by a fresh `guidance` frame; the new message shows in `inbox`. */
  | { type: 'regenerateGuidance'; messageId: string; text: string }
  /** The user's direct edit of ONE entry's tags and text, no triage. A refused tag or title fails
   *  the intent with the tracker's reason. Answered by a fresh `guidance` frame. */
  | { type: 'editGuidance'; entryId: string; tags: string[]; text: string; rule: string }
  /** Move every entry filed under tag `from` to tag `to`, held to the checks triage coins tags by.
   *  A refused name fails the intent with the tracker's reason. Answered by a fresh `guidance` frame. */
  | { type: 'renameGuidanceTag'; from: string; to: string }
  /** The user's own rule filed straight under `tag`, no triage: `text` is the title line, then the
   *  rule. A refused text fails the intent with the tracker's reason. Answered by a fresh `guidance`
   *  frame. */
  | { type: 'addGuidanceRule'; tag: string; text: string; rule: string }
  | { type: 'lookAgain'; role: WorkerRole }
  /** Open the editor settings at the task-lane count. */
  | { type: 'setTaskLanes'; lanes: number }
  /** Retry a model that is off for lack of tokens: drop its hold and let the lanes look again. No
   *  `model` = every model on the account. Still out of tokens? The next run holds it again. */
  | { type: 'retryModel'; profile: string; model?: string }
  | { type: 'moveTask'; taskId: string; before?: string; after?: string }
  | ({
      type: 'parkAnswer';
      taskId: string;
      questionId: string;
      answer: string;
      /** Files pasted or picked into the answer box; the host hangs them on the answered question. */
      attachments?: CaptureAttachment[];
      /** The folder the answer was typed in. The host records it there even after a tab switch. */
      root?: string;
    } & SelectionFlag)
  /**
   * THE USER SETS A TASK ASIDE — the proto's "postpone", the mirror of `finishTask`.
   *
   * Routed through the `state` page with `"to":"feedback"`: a live state (the work is still owed)
   * that the router will not serve, because `dfsLeaf` only ever hands out a task in `open`. So the
   * row stops being dispatched without being archived, and the board paints it under `Parked`
   * beside the question-held rows — the same group, because to a reader they are the same fact:
   * nothing moves here until you come back to it.
   *
   * Undone by `reopenTask`, which is why this one is not modal either.
   */
  | { type: 'parkTask'; taskId: string }
  /**
   * THE USER STOPS THE TASK A WORKER IS ON. Parks it (`feedback`), after a confirm: the row leaves
   * `in_progress`, so the lane's `enforceClaim` stops that worker and serves the next task. The
   * work log stays, and Reopen puts it back in the queue.
   */
  | { type: 'stopTask'; taskId: string }
  | { type: 'pickBin'; backend: ProfileBackend }
  /** Re-read which services each `mcp` lane account has connected. */
  | { type: 'reloadMcp' }
  | { type: 'refreshAccounts' }
  | { type: 'removeAccount'; accountId: string }
  /**
   * THE USER BRINGS A TASK BACK — off `done`, off `archive`, off `feedback` and into `open`, where
   * the router can serve it again.
   *
   * The half that made the other two safe to offer without a confirmation, and the half the board
   * has been missing since `discardTask` landed: archiving was documented there as "a one-way trip
   * as far as the dashboard is concerned". It is not one any more.
   *
   * `{"page":"state","to":"open"}`, which already knows what reopening costs: a task coming back
   * from `done`/`validating` has its stale per-AC checks cleared and a note stamped saying the
   * prior completion evidence no longer holds (see `runState`).
   *
   * NOT offered on a question-held row. That state is written by a DB event off the unanswered
   * count, so setting it to `open` would be reverted by the tracker within the same write — the
   * way back from there is answering the question, on the Questions tab.
   */
  | { type: 'reopenTask'; taskId: string }
  | { type: 'resubscribe' }
  /** Stop every worker NOW — distinct from pause, which only stops the next one. Also pauses, so
   *  the lanes do not immediately spawn replacements for the ones just stopped. */
  | { type: 'setActiveProfile'; name: string }
  /**
   * Stop the workers ANOTHER extension host left running against this tracker, and hand the tasks
   * they were holding back to the pool. Neither pause nor "Stop workers" is this: pause governs
   * this window's lanes, and Stop is about work this board can see. A worker from a window that
   * was reloaded answers to nothing here and keeps its task `in_progress` forever.
   */
  | { type: 'setPaused'; paused: boolean }
  /**
   * ── EDITING ONE LANE'S CHAIN ────────────────────────────────────────────────────────────────
   *
   * Three intents over `LaneChain.steps`, one per gesture the lane card offers. Each one is applied
   * by the host to the WHOLE chain in a single settings write, so an order change is never half
   * applied and a step never lands between two writes of its neighbours.
   *
   * `index` is the step's position in the lane's own list, 0-based; step 0 is what the lane runs.
   * An index the chain does not have is ignored rather than appended — the card and the host can be
   * a frame apart, and a stale click must not invent a row.
   *
   * THERE IS NO "add step" INTENT. A row being filled in names no model yet, and a stored step with
   * no model is not a step — user ruling, 2026-09-24: "Must be no preselected model on account,
   * user must always pick manually, then it is saved." So the new row is a DRAFT in the card, and
   * reaches settings as `setLaneStep` at `index === steps.length` once it names both.
   */
  | {
      type: 'setLaneStep';
      role: LaneRole;
      index: number;
      /** A step given a NEW account keeps no model: the rosters are disjoint per backend, and even
       *  within one the old id may be something this account cannot run. The card asks again. */
      profile?: string;
      /** `''` is never sent: a step with no model is not a step (see `LaneStep`). */
      model?: string;
      /** `''` means "the CLI's default" and clears the stored level. */
      effort?: EffortLevel;
      off?: boolean;
    }
  | { type: 'removeLaneStep'; role: LaneRole; index: number }
  /** Reorder within one lane. `from`/`to` are positions in the chain AFTER the step is lifted out,
   *  which is what the up/down buttons compute. */
  | { type: 'moveLaneStep'; role: LaneRole; from: number; to: number }
  /** Switch a whole account on or off — user ruling, 2026-09-22: "we need to be able to switch off
   *  the whole profile […] then it is just skipped to a further fallback". Switching off leaves
   *  every step naming it exactly where it was; the chain steps over it and keeps walking. `until`
   *  (epoch ms, off only) time-boxes it: the account comes back on by itself at that instant. */
  | { type: 'setProfileEnabled'; profile: string; enabled: boolean; until?: number }
  /** Switch one notification on or off — `progressHarness.notifications.<kind>`. */
  | { type: 'setNotification'; kind: NotificationKind; enabled: boolean }
  | { type: 'setSkillOn'; root: string; name: string; on: boolean }
  | { type: 'setPluginOn'; id: string; on: boolean }
  | { type: 'reloadExtras' }
  /** Forget a capability this model once denied having — the one way out for a model that gains
   *  sight in a later release. The roster re-claiming it does NOT clear it by itself. */
  | { type: 'forgetIncapability'; profile: string; model: string; capability: 'vision' }
  /** Make a folder ACTIVE. An open tab is switched to without restarting anything; a folder not
   *  open yet becomes a tab — unpinned when `preview` (see `FolderTab.preview`). `dir` is a
   *  `TrackerRootOption.dir` or a `FolderTab.root`. */
  | { type: 'setTrackerRoot'; dir: string; preview?: boolean }
  /** Pick a folder with the OS dialog and open it as the active tab — its `.guide/` imported when
   *  it has one, created when it does not. A folder already open is just switched to. */
  | { type: 'addFolderTab' }
  /** Close one tab and stop that folder's lanes. Closing the active tab activates a neighbour;
   *  the last tab cannot be closed. */
  | { type: 'closeFolderTab'; root: string }
  /** Set a tab's display name. An empty (or blank) name resets it to the folder's own name. */
  | { type: 'renameFolderTab'; root: string; name: string }
  /** Pin a preview tab — its name stops being italic. */
  | { type: 'pinFolderTab'; root: string }
  /** Remember which view tab (board, tasks, …) a folder is on, and the task a link opened in it,
   *  so it reopens there. */
  | { type: 'setFolderView'; root: string; view: string; task?: string }
  /** "Sign in again": run the browser sign-in for an account that ALREADY exists, in its own
   *  config directory. The same flow as adding one, minus making the directory — this is what a
   *  logged-out account needs, and without it the only way back in was to add a second account
   *  with the same name or to open a terminal. */
  | { type: 'signInAccount'; accountId: string }
  | { type: 'dismissSignedOut'; accountId: string }
  | { type: 'stopOtherSessions' }
  /** "Use this account": the one act that creates a profile. It names a DISCOVERED account by id
   *  and nothing else — no typed name, no backend to declare — and the host derives the whole
   *  stored shape from that account (see `storedProfile`). Replaces the old `upsertProfile`, which
   *  carried a hand-built `Profile` and was how a typed slot name got in. */
  | { type: 'stopWorker'; agent: string }
  /** "Add a Claude account": create a fresh Claude config directory under `~/.claude-accounts` and
   *  run `claude auth login` for it, which opens the user's BROWSER. The approval happens there,
   *  as them — the host waits for the CLI to finish and then reads the account's email back out of
   *  the directory, so the row labels itself. */
  | { type: 'stopWorkers' }
  /**
   * "TAKE OVER": this window asks for a folder another editor window is working. It only ever
   * writes a CLAIM — the window that holds the folder pauses itself and hands over once its own
   * workers have finished, and this board stays blocked until they have actually exited. See
   * `extension/folder-ownership.ts` for why the hand-off is ordered that way.
   */
  | { type: 'takeOverFolder' }
  /**
   * THE ANSWER LEADS TO WORK — a task filed from the note the reader is looking at, the other half
   * of the same ask `followUpNote` serves. USER, 2026-09-22 (msg:u0x00pgrrjj6g1wvtl6j): _"…or
   * trigger a task from there, if LLM sees my response leads to it"_.
   *
   * `ask` is the reader's own framing and MAY BE EMPTY, unlike `followUpNote`'s: the note's
   * ask/answer are grounding enough on their own, and the press is the instruction. The host
   * composes both into the words (see `taskFromNoteWords`).
   *
   * Routed through `capture-message` like every other door onto triage, so what lands is a MESSAGE
   * and triage is still what writes the task — the webview does not get to file work directly, and
   * the acceptance criteria are derived where every other task's are.
   *
   * It does NOT acknowledge the note, for the same reason a follow-up does not: making work out of
   * an answer is not being done with it.
   */
  | ({ type: 'createTaskFromNote'; noteId: string; ask: string } & SelectionFlag)
  /** "Delete account": forget an ADDED Claude account entirely — its stored profile, and the
   *  config directory holding its sign-in. The account id is all that travels: the host derives
   *  the directory from it and refuses anything that is not one of its own, so no path the webview
   *  invents can be deleted. The CLI's own account (`claude:default`) is not deletable at all. */
  | { type: 'useAccount'; accountId: string }
  | { type: 'webviewEcho' }
  | { type: 'webviewError'; message: string; stack?: string };

/**
 * An intent as it travels: the act, plus an id the host ECHOES BACK.
 *
 * Without it the webview could only ever learn what happened by waiting for the next whole
 * snapshot — which is why nothing could be applied optimistically (no rollback signal) and no
 * control could disable itself while its own write was in flight (no pending signal). The id is
 * minted by the webview, is meaningless to the host beyond being echoed, and is optional so an
 * intent sent by anything that does not care (a test, a future surface) still works.
 */
export type WebviewIntent = WebviewIntentBody & { id?: string };

/** The user's moves on ONE parked finding — what a Findings-tab card can send. */
export type FindingMove = Extract<
  WebviewIntentBody['type'],
  'approveFinding' | 'disapproveFinding' | 'dismissFinding' | 'holdFinding' | 'unholdFinding'
>;

/** Host -> webview state pushes. */
export type HostMessage =
  /**
   * ONE ATTACHMENT'S BYTES, answering one `loadAttachment`. Base64 without the `data:` prefix —
   * the same encoding the tracker stores and `CaptureAttachment` sends the other way — plus the
   * MIME the webview needs to build the `data:` URL it hands an `<img>` or a `<video>`.
   *
   * No error field: a file that cannot be read fails the intent, so the refusal reaches the same
   * `intentFailed` channel as every other one and the card says so where the reader is looking.
   */
  /**
   * ONE PAGE OF PAST ACTIVITY, answering one `loadActivityHistory`. Newest first, every line
   * strictly older than the `before` the request named — echoed back so a page that arrives after
   * the reader has scrolled on can still be placed.
   *
   * `more` is false only when the host has reached the end of the history it can read: the dialog
   * stops asking then and says so, instead of firing a request at every scroll event forever.
   */
  | { type: 'activityHistory'; before?: string; events: ActivityEvent[]; more: boolean }
  | { type: 'attachment'; id: string; mime: string; data: string }
  | { type: 'error'; message: string }
  /** One page of done tasks starting at `offset`; `total` counts them all. The next page starts
   *  at `offset + tasks.length`. `root` is the folder they were read for. */
  | {
      type: 'finishedTasks';
      archived: boolean;
      offset: number;
      total: number;
      tasks: BoardFinishedTask[];
      root: string;
    }
  /** One task, answering one `loadTask`. A missing task fails the intent instead. */
  | { type: 'task'; task: BoardTask }
  /** Every entry of the topic index, oldest first, answering `loadGuidance` or `removeGuidance`.
   *  `root` is the folder it was read for. */
  | { type: 'guidance'; entries: BoardGuidanceEntry[]; root: string }
  /** Every stored recipe the folder sees, nearest scope first, answering any recipe intent. */
  | { type: 'recipes'; recipes: BoardRecipe[]; root: string }
  /** Latest automatic recipe revisions, newest first, answering `loadAutoRevisions`. */
  | { type: 'autoRevisions'; revisions: BoardAutoRevision[]; root: string }
  /** Queued slow checks, oldest first, answering `loadSlowChecks`. */
  | { type: 'slowChecks'; checks: BoardSlowCheck[]; root: string }
  /** Live check runs, oldest first, answering `loadLiveRuns` / `controlLiveRun`. */
  | { type: 'liveRuns'; runs: BoardLiveRun[]; root: string }
  /**
   * THE SELECTION THE TOGGLE WOULD ATTACH — pushed whenever it changes, and on `boot`. `null` when
   * no text editor holds a non-empty selection.
   */
  | { type: 'editorSelection'; selection: EditorSelectionView | null }
  /**
   * ONE INTENT, FINISHED. `ok` carries no payload on purpose: what changed arrives as a snapshot
   * like any other change, and duplicating it here would be a second, drifting source of truth.
   * A failure carries the message the tracker page itself printed — the user acted, so the reason
   * it did not happen is theirs to read, not the output channel's.
   *
   * `taskGone`: the task the intent named is not in the tracker. The board re-reads, so the row
   * goes, and the failure is no reason for the banner, which says the tracker is unhealthy.
   */
  | { type: 'intentFailed'; id: string; message: string; taskGone?: true }
  | { type: 'intentSettled'; id: string }
  /**
   * THE HOST HAS INTENT `id` AND IS WORKING IT. NOT an ack: the outcome still follows. Posted
   * before the write, so the webview's 35s "no answer" clock measures the host being there at all,
   * not how long a write, a board read or a modal the user is reading takes.
   */
  | { type: 'intentReceived'; id: string }
  /**
   * THE USER PICKED THE CONFIRM LABEL — intent `id` is greenlit, and the webview may paint its
   * optimistic effect now, while the write streams in behind it.
   *
   * NOT an ack: the intent stays pending until `intentSettled`/`intentFailed`. The confirmed task
   * handlers post it between the modal and the write, so the frames reach the webview in order —
   * paint on `confirmed`, then the outcome.
   */
  | { type: 'confirmed'; id: string }
  /**
   * ONLY WHAT MOVED, on top of the frame numbered `version - 1`.
   *
   * `version` is monotonic per webview and shared with `snapshot` frames: a patch whose version is
   * not exactly one past the last frame this webview applied means a frame was lost, and the
   * webview asks for a full one (`resubscribe`) instead of folding a patch onto the wrong base.
   * The delta itself is `board-delta.ts`, which both ends import — one definition of what a patch
   * means, not a producer's and a consumer's.
   */
  | { type: 'patch'; version: number; delta: BoardDelta }
  | { type: 'snapshot'; payload: BoardSnapshot; version?: number }
  /**
   * A FOLDER NOT OPEN, read behind: every folder stays live, and the webview keeps this read so a
   * switch to it paints its latest state at once. Never painted while another folder is open.
   */
  | { type: 'folderBoard'; payload: BoardSnapshot };

/**
 * Everything the dashboard needs to render, in one serialisable object. This is the reactive
 * source of truth for the UI; it is rebuilt and pushed whenever the tracker or agent world
 * changes.
 */
/**
 * ONE STEP OF A LANE'S CHAIN, as the lane's row paints it — user ruling, 2026-09-25: "each lane
 * should show personal fallback chain (up to active model), showing in colors disabled, timeout
 * (with time) and active."
 *
 * The list a lane carries ends at the step that is RUNNING: everything above it was tried and
 * stepped over, and what is below was never consulted. `state` is the same verdict the spawn
 * reached (`chainTrace` and `pickFor` share it), so the colours cannot drift from the decision.
 */
export interface ChainStepView {
  profile: string;
  model: string;
  /**
   * `running` — this is the step the lane runs (the last row, and the only one of its kind).
   * `cap` — out of budget until `until`. `switchedOff` — the user's own switch, on the account or
   * on the row. `signedOut` — credentials expired. `runFailed` — the CLI was asked and died without
   * answering. `capability` — the model cannot do the piece of work in hand. `missing` — the step
   * names an account that is not in use any more.
   */
  state: 'running' | 'cap' | 'switchedOff' | 'signedOut' | 'runFailed' | 'capability' | 'missing';
  /** For `cap`: the epoch ms the hold runs to, so the row counts down locally. */
  until?: number;
}

/**
 * ONE CAPPED ACCOUNT, as the board paints it. Everything here is a fact, not a diagnosis: the
 * harness never tells the reader what to do about a cap beyond what they already configured.
 */
export interface LimitView {
  /** The profile (account) on hold — `Profile.name`. */
  profile: string;
  /** Which cap the CLI named: session, weekly, monthly, fast, usage or rate — or gone (the model
   *  is not in the CLI's roster any more). */
  kind: string;
  /** The CLI's own sentence, quoted. The board shows it because a paraphrase of a provider's
   *  limit message is a guess about somebody else's billing. */
  raw: string;
  /** Epoch ms the hold runs to — the board counts down to it locally, so the number moves without
   *  a repaint from the host. */
  until: number;
  /**
   * Every lane this cap touches: the ones running as this account AND the ones that merely have it
   * somewhere in their chain. The second kind is why the list exists at all — a lane that already
   * stepped to its stand-in is no longer assigned the capped account, and reading only assignments
   * made the board announce "no lane is bound to it" about the very lane the cap had just moved.
   */
  lanes: LaneRole[];
  /**
   * The models held on this account. EMPTY MEANS THE WHOLE ACCOUNT — a cap the CLI reported without
   * naming a model holds every model on it. One card is drawn per account however many holds it
   * has, and this is what keeps that merge honest: two models capped is two names on one row, not
   * two rows that read as two accounts (MEASURED 2026-09-25, when it was).
   */
  models: {
    model: string;
    until: number;
    /** Set when the CLI no longer has this model: its own "not found" sentence. Nothing counts down
     *  to it — the hold lifts when model discovery lists the model again. */
    gone?: string;
  }[];
  /** Of those, the ones actually HELD UP — assigned this account and unable to run until the reset.
   *  A lane in `lanes` but not here has a stand-in and is working; the row says which. */
  stopped: WorkerRole[];
  /** What is running in its place, "profile (model)", when a configured fallback took over. */
  fallbackTo?: string;
  /** Why no fallback is running, when none is — a missing rule, a target the user has not
   *  permitted, a cross-CLI rule with no model named, a chain that loops, or a chain whose every
   *  account is capped too. One sentence, already written for a person. */
  fallbackBlocked?: string;
  /**
   * THE PROMOTION — when the walk follows a chain of capped accounts, the earliest instant ANY of
   *  them lifts its cap (epoch ms), so the board can say "then personal in 23s" before this
   *  account's own reset (the running stand-in steps to that hop first). Absent = nothing lifts
   *  before this account's own reset, or the move was not cap-driven.
   */
  resumeAt?: number;
  /** The pair that lifts at `resumeAt`, "profile (model)", when it is not this account itself. */
  nextUp?: string;
}

export interface BoardSnapshot {
  connected: boolean;
  /**
   * THE TRACKER HALF IS STILL BEING READ. Set only on the first frame a reader gets, sent before
   * the connect and the board read have returned: settings, accounts, folder tabs and workers need
   * no tracker, so they paint at once while every tracker-backed list keeps its loading state.
   */
  trackerPending?: boolean;
  projectDir: null | string;
  /**
   * WHETHER THIS WINDOW MAY WORK THIS FOLDER AT ALL. Anything but `owner` blocks the whole board —
   * see `BoardOwnership`. Absent on a snapshot built before ownership was resolved, which the
   * webview reads as "not blocked": a board that blocked itself on a missing field would be a
   * window unable to work a folder nobody else has.
   */
  ownership?: BoardOwnership;
  /** The folder the board is CURRENTLY pointed at — the user's pick, or the default resolution.
   *  Null before activation has resolved one. */
  root?: null | string;
  /** True when `root` already holds a `.guide/`. False is normal and not an error: the board shows
   *  empty counts, and a tracker is created only if the user adds a task in that folder. */
  rootHasTracker?: boolean;
  /** Every folder the board can be switched to, already in picker order (current, then parents
   *  with a tracker nearest-first, then children with one nearest-first). */
  roots?: TrackerRootOption[];
  /** Every open folder tab, in tab order, the active one flagged. */
  tabs?: FolderTab[];
  /** Sticky host-side health message (e.g. missing SurrealDB binary, daemon timeout). Null when healthy. */
  error?: null | string;
  counts: BoardCounts;
  tasks: BoardTask[];
  questions: BoardQuestion[];
  /** Every question the USER answered, newest answer first — the Questions tab's history under
   *  the open queue. Absent = not read. */
  answeredQuestions?: BoardAnsweredQuestion[];
  /** Answers CLAUDE owes the USER (Mechanism B, the `claude_note` table) that the user has not
   *  acknowledged yet — the INVERSE direction from `questions`. Acknowledging one takes it off
   *  this list without deleting the row. */
  notes: BoardNote[];
  /** Findings a worker PARKED (a Claude message) that wait for the user to approve them into
   *  triage or dismiss them — and the ones the user put on hold (`held`) — oldest first. */
  findings: BoardFinding[];
  /** Findings already approved or dismissed, newest decision first. The Findings tab keeps the
   *  ones decided since the webview last reloaded. Absent = not read. */
  resolvedFindings?: BoardResolvedFinding[];
  /** Autoaccept and the capture policy. Absent = not read, which the Findings tab paints as
   *  unknown rather than as "off". */
  findingSettings?: BoardFindingSettings;
  /** Every message not yet triaged — the user's and Claude's parked findings — oldest first, for
   *  the Tasks view. Absent = not read. */
  inbox?: BoardInboxMessage[];
  agents: BoardAgent[];
  /**
   * What has happened so far this session, newest first — worker starts and returns, lane holds,
   * and the workers' own progress/finding/decision lines. Session-scoped and not persisted: the
   * durable record is each task's `work_log`, which this reads rather than duplicates.
   */
  activity?: ActivityEvent[];
  lane: LaneState;
  dev?: {
    guideCmd: string;
    /** Configured worker profiles (selected model ids, account labels — never credentials). */
    profiles: Profile[];
    /**
     * WHO DOES WHICH KIND OF WORK, AND WHAT STANDS IN — one ordered chain per lane
     * (`progressHarness.laneChains`). Step 0 is what the lane runs; the rest are its fallbacks, in
     * the user's own order. `disabledProfiles` is the switch that takes a whole ACCOUNT out of
     * every chain without touching any of them; `LaneStep.off` is the same switch on one row;
     * `observedIncapable` is what the host LEARNED from a run, which outranks any roster's claim
     * about a model.
     */
    laneChains: LaneChain[];
    /** The `mcp` lane's accounts and their services, for the reload row. */
    mcpAccounts?: McpAccount[];
    disabledProfiles: string[];
    observedIncapable: ObservedIncapability[];
    activeProfile: string;
    /** Every account this machine can run workers as, already in panel order (see
     *  `enumerateAccounts`). A CLI that is not installed contributes no rows, so "one group per
     *  detected CLI" falls out of this list rather than being decided in the webview. */
    accounts: DiscoveredAccount[];
    /** Models each in-use backend's CLI truly offers (with capabilities/limits), for role pickers. */
    modelChoices: ModelChoice[];
    /** True until discovery has landed — the model pickers are disabled (and show a placeholder)
     *  rather than inviting clicks against the not-yet-profiled sample. */
    modelsLoading: boolean;
    /** Every agent CLI the extension can run, found on this machine or not. */
    backends: BackendView[];
    /** Whether the dedicated validate pass is enabled (a `validate` role is bound). */
    validateEnabled: boolean;
    /** Automatic gate watcher on (work spawns without pressing buttons). */
    watchEnabled: boolean;
    /** Which events raise a VS Code notification (`progressHarness.notifications.*`). */
    notifications: NotificationSettings;
    /** Skills for agents in this folder and plugins for every agent (`progressHarness.skillsOffByFolder` / `pluginsOn`). */
    agentExtras?: AgentExtras;
  };
}

/**
 * The tracker's tallies, as the board prints them.
 *
 * Every tracker-sourced number is NULLABLE, and null means "not read", not "none". USER REPORT,
 * 2026-09-17: the board printed 0 ready / 0 being worked / 0 being checked / 0 questions over a
 * tracker holding 46 open tasks, one validating and one unanswered question — the read had failed
 * and the host coerced the absent counts to zero, which is the same picture an empty folder draws.
 * A number that was never read must not be printed as a number.
 */
export interface BoardCounts {
  open: null | number;
  active: null | number;
  /** Tasks whose own worker called them finished, waiting on an independent check. Counted apart
   *  from both `active` and finished work: nobody is working them, and they are not done. */
  validating: null | number;
  /**
   * Tasks that cannot be picked up because something else has to finish first: a `blocked_by` that
   * is still open, or — far more often — CHILDREN that are not done, because a parent is blocked by
   * its children always. The tracker has always counted these; the board did not carry the number,
   * so a folder whose live tasks were all parents or all gated painted every tile 0 and read as an
   * empty tracker (user report, 2026-09-18: "30+ tasks, and it says 4 finished and no more").
   */
  blocked: null | number;
  /**
   * Every task that is neither done nor archived — the honest "how much is left" total, and the
   * only figure here that cannot be mistaken for a lane's occupancy. The tiles above it are a
   * breakdown OF this number.
   */
  remaining: null | number;
  parked: null | number;
  questions: null | number;
  /**
   * Tasks finished SINCE THIS WINDOW OPENED — not since midnight. It is counted by the host beside
   * the activity feed (`extension/activity.ts`), has the feed's lifetime exactly (a reload or a
   * root switch starts it at 0) and is never persisted. It used to be a literal `0` on every
   * snapshot, so the one tile that could show movement always read zero.
   */
  doneSession: number;
  triaging: null | number;
  unprocessed: null | number;
  /** User messages triaged but not yet judged fulfilled. `null` = not read. */
  unfulfilled?: null | number;
  /** Messages fulfilled since this window opened — host-counted like `doneSession`. */
  fulfilledSession?: number;
}

/**
 * ONE CONTEXT NOTE on a task — a `dx_notes` block, as the board paints it.
 *
 * Context is everything added to a task AFTER it was filed: background, a correction, a finding a
 * worker logged, the user's own note from the task card. The tracker keeps it in one append-only
 * `dx_notes` blob and printed it to a TERMINAL only, so the board — the surface a human actually
 * reads a task on — showed none of it (user report, 2026-09-21: "task view doesn't show all the
 * relevant things: context added, attachments, message that caused it").
 *
 * Parsed HOST-SIDE by the tracker's own `taskNotes`, never re-parsed here: the handle is a hash of
 * the note's text and the retirement marker is inline in it, and a webview that split the blob
 * itself would be a second definition of what a note is.
 */
export interface BoardTaskNote {
  /** The `dx……` handle printed beside this note everywhere, and what `correct-note` /
   *  `supersede-note` address it by — so a reader can quote it back at an agent. */
  id: string;
  /** The note itself, without the retirement marker (that is `supersededBy`). */
  text: string;
  /** Set when this note has been RETIRED into a later one, whose handle this is. It must never be
   *  painted as a live instruction — a retired ruling read as an order is the failure that made
   *  retirement exist. */
  supersededBy?: string;
  /** It states a measurement (a count, a baseline, "it passes now") and names no way to re-take
   *  it: true WHEN WRITTEN, with nothing claiming it still is. Derived from the note's text by the
   *  tracker, so it applies to the whole existing corpus. */
  measuredThen: boolean;
}

/**
 * ONE `work_log` ENTRY, split by the same `parseEntry` the activity feed uses: the stamp and the
 * `[finding]` / `[decision]` marker become fields, the rest is the worker's text untouched.
 */
export interface BoardTaskLogEntry {
  /** When it was logged; absent for an entry written without a stamp. */
  at?: string;
  kind: Extract<ActivityKind, 'decision' | 'finding' | 'progress'>;
  /** The lane that wrote it, read off its `[task]` / `[triage]` / `[validator]` mark. */
  lane?: WorkerRole;
  text: string;
  /** A rule acknowledgement or background-command heartbeat (`isRoutineLogEntry`): folded away on the card. */
  routine?: true;
}

/**
 * ONE FILE ATTACHED TO A TASK, as the board paints it — WITHOUT its bytes.
 *
 * An attachment is a file that arrived WITH an ask: a screenshot pasted into the capture box, and
 * stored in the tracker database (user ruling `q9ia45k`). A task owns no bytes of its own — it
 * reaches them through the messages it was filed from — and until now the only reader was the
 * terminal (`guide attachment list`), so a person reading the task on the board could not tell it
 * had a screenshot on it at all (user report, 2026-09-21).
 *
 * The base64 `data` is deliberately NOT here. One stored file may be 12 MB, the board snapshot is
 * re-sent on every tracker change, and what a reader needs first is the DESCRIPTION — the same
 * describe-once rule the ruling sets and the terminal listing follows.
 */
export interface BoardTaskAttachment {
  /** The `att:……` short id, which is how `guide attachment open|describe` addresses this file —
   *  so a reader can quote it straight back at an agent. */
  id: string;
  /** Display name (`clipboard-1.png` when the clipboard carried none). */
  name: string;
  /** MIME type as the source reported it (`image/png`, …). */
  mime: string;
  /** Decoded byte length. Formatted for display by the webview's own `humanSize`. */
  size: number;
  /** What an agent that opened this file recorded seeing. ABSENT = nobody has looked at it yet,
   *  which is a thing the card says out loud rather than leaving as an empty space. */
  description?: string;
}

/**
 * ONE MESSAGE A TASK WAS FILED FROM — the words that caused it, verbatim.
 *
 * A task is written BY an agent, out of something a person said; the `ask` on the card is already
 * that agent's restatement. The user's own sentence is a separate row (`MessageRecord`) the task
 * points at, and until now the only reader of it was the terminal (`linkedMessages` in
 * `tracker/display.ts`, printed at the top of every `{"page":"start"}`) — so a person reading the
 * task on the board could not see what they had actually asked for, only what was made of it (user
 * report, 2026-09-21).
 *
 * The `text` is carried IN FULL and never truncated, for the same reason `messageRowFull` fences
 * it rather than clipping it to 80 characters: a task is judged against the ask, and a clipped ask
 * is one somebody will act on the wrong half of. The card puts it behind a disclosure instead.
 */
export interface BoardTaskMessage {
  /** The `msg:……` short id, the handle every tracker page addresses this message by — so a reader
   *  can quote it straight back at an agent. */
  id: string;
  /** The message body, verbatim and complete. Rendered as markdown, like every other tracker
   *  prose field. */
  text: string;
  /** ISO stamp of when it was said, for the "when was this asked" the card prints. */
  createdAt?: string;
  /**
   * Whether triage has already consumed this message. TRUE = context only, there is nothing to do
   * with it here; FALSE = it is still the triage lane's to process. Both states are said in WORDS
   * on the card and not left to be inferred, exactly as `linkedMessages` says them: linking IS
   * triage in the usual case, but AC-first triage links with `markProcessed: false` and the
   * message stays the unprocessed head — so neither reading can be assumed of the other.
   */
  triaged: boolean;
  /** How many shared-context entries (IDE selections, images) came with it. Absent/0 = none; the
   *  entries themselves live behind the terminal's `chain` page, so the card reports the count
   *  rather than pretending to show them. */
  contextCount?: number;
}

/**
 * ONE EMBEDDED QUESTION ON A TASK, resolved or not, as the task card paints it.
 *
 * A question LIVES ON the task it is about (`TaskQuestion`), so the decisions a piece of work
 * turned on are part of that work's record — and the board showed none of them on the task: the
 * Questions tab carried the OPEN queue across every task and nothing else durable, so a question
 * already answered was readable nowhere but a terminal (user report, 2026-09-21: "task view
 * doesn't show all the relevant things … questions and answers").
 *
 * Distinct from `BoardQuestion` — that is a queue, filtered to what is still unanswered and
 * addressed to the user; this is one task's OWN history, unfiltered, in the order the tracker
 * stores it. It is also the ONLY place a resolved question is readable on the board, since the
 * separate feed of unacknowledged resolutions was removed (user ruling, 2026-09-22).
 */
/**
 * THE SUMMARY THAT MARKS A TASK HELD FOR A DESCRIPTION — written by the host when nothing in reach
 * can read an attached image, and read by the board to paint that image beside the question.
 *
 * It lives in shared code because both ends turn on the same string and neither may import the
 * other: the extension writes it (`vision-gate.ts`), the webview recognises it (`TaskRow.vue`).
 * USER RULING, 2026-09-22: "make task blocked until user describes what is on image (and let
 * preview it)" — the preview is only findable through this marker.
 */
export const VISION_HOLD_SUMMARY = 'no model in use can read the attached file';

export interface BoardTaskQuestion {
  /** The `q……` handle — what `{"page":"answer"}` addresses this question by, so a reader can quote
   *  it straight back at an agent. */
  id: string;
  ask: string;
  /** The tracker's own ~10-word summary. Carried because `VISION_HOLD_SUMMARY` identifies the one
   *  question the card paints an image beside. */
  summary?: string;
  /** Done-when for the answer: what an answer has to settle. Shown while the question is open. */
  verify?: string;
  /** ISO timestamp of when it was parked. */
  askedAt?: string;
  /** The USER's answer, verbatim, and nothing else ever — a settlement is `settled` below, kept
   *  apart exactly as the tracker keeps it so no surface can render an agent's reasoning as
   *  something the user said. */
  answer?: string;
  /** ISO timestamp of the answer. */
  answeredAt?: string;
  /** The resolution recorded EVIDENCE determined, written by a worker. Never the user's words. */
  settled?: string;
  /** WHAT determined `settled` — the row, file or measurement a reader can go and check. */
  settledBy?: string;
  /** Set when the recorded `answer` was RETRACTED as wrong: the replacement it was retracted into.
   *  The answer itself stays readable (it is the user's, and is never rewritten); this is what
   *  stops it being read as current, and a card that painted it unmarked would be handing a reader
   *  a wrong instruction. */
  answerRetractedTo?: string;
  /** WHAT says the retracted answer was wrong — normally the user's own later words, quoted. */
  answerRetractedBy?: string;
}

/**
 * ONE CRITERION A WORKER VERIFIED, AND WHAT IT VERIFIED IT WITH — the board's copy of the tracker's
 * `PersistedAcCheck`.
 *
 * The evidence travels with the state on purpose: a tick nobody can interrogate is the same
 * unexplained glyph the numbered list was built to get rid of. `checked` is the command run or the
 * file+lines read, `result` is what came back — the two halves a reader needs to decide whether to
 * believe the tick.
 */
export interface BoardTaskAcCheck {
  /** 1-based index into `acs` — the same number the `AC N` label paints and `complete` indexes. */
  ac: number;
  checked: string;
  result: string;
  /** Set when no executable proof ran for it at completion: why it rests on judgement. */
  judgement?: string;
  /** Set when the criterion is taken from a subtask's own verification: that subtask's short id. */
  subtask?: string;
}

/**
 * ANOTHER TASK, NAMED WELL ENOUGH TO BE RECOGNISED — what a relation points at.
 *
 * An id alone is not a relation a reader can use: `part of av16v0` says a parent exists and nothing
 * about what it is, so the row still has to be left to find out. The one-liner travels with the id
 * for the same reason the state pill carries a word as well as a colour.
 */
/** One research run a task spawned (`TaskRecord.research`), as the board lists it under the task. */
export interface BoardTaskResearch {
  id: string;
  question: string;
  state: 'running' | 'answered' | 'failed' | 'timed-out' | 'abandoned';
  /** Answered and the parent has not read it back yet. */
  unread?: boolean;
  /** ISO time of the spawn. */
  createdAt: string;
}

export interface BoardTaskRef {
  /** The full tracker id — the same handle `BoardTask.id` carries, so a reader can look it up. */
  id: string;
  /** The task's `summary`, its `ask` when it has none, and its id when it has neither. Never
   *  empty: a chip reading `part of` with nothing after it is worse than no chip. */
  summary: string;
}

/** One task counted by `BoardTask.linked`: a `blocked_by` edge or a `related_to` one. */
export interface BoardTaskLink extends BoardTaskRef {
  kind: 'blocker' | 'related';
  /** The other end is done or archived — a blocker that no longer holds anything. */
  done?: true;
}

export interface BoardTask {
  id: string;
  ask: string;
  /** `validating` is its own board state rather than folded into `in_progress` or `done`: a worker
   *  called it finished and nothing has checked that yet, so it is neither being worked (no lane
   *  holds it) nor finished (it can still come back). Both of the folds would have lied. */
  state: 'blocked' | 'done' | 'in_progress' | 'open' | 'validating';
  /** The tracker's own state, kept for precise labels (e.g. `questions`, `feedback`). */
  stateRaw?: 'archived' | 'done' | 'feedback' | 'in_progress' | 'open' | 'questions' | 'validating';
  summary?: string;
  verify?: string;
  why?: string;
  acs?: string[];
  tags?: string[];
  acsTotal?: number;
  /**
   * WHICH criteria are already closed — the per-item state that makes the list above a checklist
   * instead of a numbered paragraph list. One entry per criterion a worker has VERIFIED: `ac` is
   * its 1-based index into `acs`, `checked` what was actually run or read, `result` what that
   * showed. Read straight off the tracker's own durable record (`TaskRecord.ac_checks`, written
   * mid-work by `{"page":"ac"}` and cleared when a done task is reopened), so a tick on the board
   * and the terminal's "Per-AC progress" line are the same fact and cannot drift apart.
   *
   * Absent or empty means nothing is verified yet — the normal state of a task nobody has worked.
   * It never means "the board does not know": every task the host sends carries this field when it
   * has any checks at all.
   */
  acChecks?: BoardTaskAcCheck[];
  /** Research runs this task spawned, oldest first. Absent = none. */
  research?: BoardTaskResearch[];
  /** The precedence rank AS PRINTED (2 decimals) — a label, never an ordering key. */
  priority?: string;
  /**
   * The same rank UNROUNDED, which is what any list of these must sort on. `prioritizeTask` places
   * a task at the MIDPOINT between its neighbours, so a few reorders into one gap produce ranks
   * like 0.0078 that `priority` prints identically as "0.01" — sorting the printed form would tie
   * them and the reorder buttons would appear to do nothing. Absent = unprioritized.
   */
  rank?: number;
  /** Filed as a FINDING under the task being worked (`TaskRecord.finding`) — served before its
   *  unmarked siblings. Absent = not a finding. */
  finding?: boolean;
  /**
   * Position in the order the router will serve the board (`foldServeOrder`) — THE ordering key of
   * the Tasks view. Absent only on a row the router's forest did not contain.
   */
  serveIndex?: number;
  /** Open, but the router will not reach it until a question, a defer or an ancestor's hold
   *  resolves — painted under Blocked rather than among the work it is not part of yet. */
  held?: boolean;
  /** Taken by the task lane right now (`foldReadyNow`): the rows "Ready to work" lists. `false` on
   *  an open row the lane does not take yet; absent when the host did not say. */
  ready?: boolean;
  /** On a `held` row: what holds it (`foldServeOrder`'s `holds`). `id` is short; for `self` it is
   *  the row's own id. */
  heldBy?: { id: string; summary: string; via: 'ancestor' | 'blocker' | 'self' | 'subtask'; why: string };
  linked?: number;
  files?: number;
  createdAt?: string;
  /** Deferred by a worker (`defer` page): not served until `until` (ISO) and while `on` stands. */
  deferred?: { until?: string; on?: string; reason?: string };
  /**
   * The CONTEXT accumulated on this task since it was filed — the `dx_notes` blocks, oldest first,
   * exactly the list and the order the tracker's own `show` prints. Absent when the task carries
   * none. Never folded into `ask`: the body is what the task was filed as, and a note is what was
   * learned afterwards.
   */
  notes?: BoardTaskNote[];
  /**
   * The files that arrived WITH this task — every attachment on every message it was filed from,
   * oldest first, bytes excluded. Absent when the task carries none, so no card paints an empty
   * "Attachments (0)" heading.
   */
  attachments?: BoardTaskAttachment[];
  /**
   * The messages this task was FILED FROM — what the user actually said, oldest first, in the
   * order the task stores them. Absent when the task was filed from none (agents file tasks on
   * each other's behalf too), so no card paints an empty heading.
   *
   * Never folded into `ask`: the ask is an agent's restatement of this, and a reader checking
   * whether the restatement is faithful needs both side by side.
   */
  messages?: BoardTaskMessage[];
  /** Whether the task came from a message the user typed or from Claude (a finding it parked, or
   *  work it filed itself). A child task carries its parent's origin. */
  origin?: 'claude' | 'user';
  /**
   * The decisions this task turned on — every embedded question it carries, open and resolved,
   * in the order the tracker stores (and prints) them. Absent when the task carries none, for the
   * same reason `notes` is: no card paints an empty "Questions (0)" heading.
   */
  questions?: BoardTaskQuestion[];
  /**
   * WHAT THE WORKERS WROTE WHILE ON THIS TASK — every `work_log` entry (progress, `[finding]`,
   * `[decision]`), oldest first, text in full. The same log a resuming worker and the validator
   * are briefed with; absent when nobody has logged anything, so no card paints an empty heading.
   */
  workLog?: BoardTaskLogEntry[];
  /**
   * WHAT THIS TASK IS PART OF — the task its `parent` edge points at, or absent when it is a root.
   *
   * Without it a subtask reads as free-standing work: the board's list is flat, so the one thing
   * that says a row is a piece of something bigger — and therefore why it is small, and what
   * finishing it serves — was readable nowhere but a terminal.
   */
  parent?: BoardTaskRef;
  /**
   * THE WHOLE `parent` CHAIN, short ids, parent first and the root last. Absent exactly when
   * `parent` is.
   *
   * USER REPORT, 2026-10-05: an FD task whose own parent was done painted flat beside FOUNDATIONS,
   * its grandparent, because the list only knew the one step up and that step was not in it. The
   * chain lets the Tasks tab count the levels through ancestors it does not show.
   */
  ancestors?: string[];
  /**
   * HOW MANY OF THIS TASK'S CHILDREN ARE STILL UNFINISHED. Absent (never `0`) when none are: a
   * parent whose children have all landed is not waiting on anything, and a row saying `0 subtasks
   * left` spends a line to say nothing.
   *
   * UNFINISHED ONLY; the total is `subtasksTotal`.
   */
  children?: number;
  /** HOW MANY DIRECT CHILDREN THIS TASK HAS, finished (done or archived) ones included — the `t` of
   *  the row's `n/t subtasks done`, where `n` is this minus `children`. Absent when it has none. */
  subtasksTotal?: number;
  /** The same unfinished children, each named, in board order — what the open card lists and
   *  links to. Absent exactly when `children` is. */
  subtasks?: BoardTaskRef[];
  /**
   * THE TASKS THIS ONE IS WAITING ON, and only the ones that are still waits: a `blocked_by` edge
   * pointing at finished work holds nothing and is dropped here, by the tracker's own
   * `openBlockers` rule rather than a second opinion of it.
   *
   * Absent when the task waits on nothing. Note this is not `linked`, which is a COUNT of every
   * `blocked_by` and `related_to` edge whatever state the other end is in.
   */
  blockedBy?: BoardTaskRef[];
  /** Every task `linked` counts, named — blockers first, then related tasks, each in stored order.
   *  Absent exactly when `linked` is 0. */
  links?: BoardTaskLink[];
}

/**
 * ONE DONE TASK, lean: only what the All tasks tab sorts and filters on. Sent in the
 * `finishedTasks` frame the tab asks for, never on the snapshot: the done history grows without
 * bound and the snapshot is re-read on every tracker write.
 */
/**
 * One check queued as slow on a pinned snapshot, as its board row shows it. `reason` = one line
 * on the last decision (marked slow and queued, retried, restarted, passed, reopened).
 */
/** One live check run under the stuck runner, as its board row shows it. */
export interface BoardLiveRun {
  pid: number;
  cmd: string;
  cwd: string;
  startedAt: number;
}

export interface BoardSlowCheck {
  task: string;
  cmd: string;
  state: 'passed' | 'reopened' | 'retrying' | 'running';
  reason: string;
  /** ISO: when it was queued; when the last decision was taken (elapsed stops there once settled). */
  queuedAt: string;
  at: string;
  /** The run's own duration once settled; absent on rows settled before it was recorded. */
  runMs?: number;
}

/** One automatic recipe revision, as the activity feed shows it. `failed` = a failing check drove it. */
export interface BoardAutoRevision {
  op: string;
  scope: string;
  version: number;
  reason: string;
  source: string;
  failed: boolean;
  /** ISO. */
  at: string;
}

/** One stored recipe (an operation the checks run), as the Recipes tab shows it. */
export interface BoardRecipe {
  op: string;
  /** "" = machine level, else an absolute folder. */
  scope: string;
  version: number;
  body: unknown;
  pinned: boolean;
  reason: string;
  source: string;
  trust: 'trusted' | 'trialled' | 'untrusted';
  /** ISO time of the last passed trial or check run; null when never verified. */
  lastVerified: null | string;
  /** Every version, oldest first. `at` is ISO. */
  history: { version: number; body: unknown; reason: string; source: string; auto: boolean; at: string }[];
}

/** One entry of the topic index — a standing rule for agents, filed under one or more tags. */
export interface BoardGuidanceEntry {
  /** Short id, `t` + 6 chars — what `removeGuidance` names. */
  id: string;
  /** Every tag it is filed under, at least one. */
  tags: string[];
  /** The whole rule: its first non-blank line is the title. */
  text: string;
  /** The one line every task brief prints under the title. Absent only on entries filed before it existed. */
  rule?: string;
  /** The guidance message triage split it from — its short id and the user's original words.
   *  Absent on entries filed any other way. */
  source?: { id: string; text: string };
}

export interface BoardFinishedTask {
  id: string;
  ask: string;
  summary?: string;
  /** ISO stamp of when it was filed. */
  createdAt?: string;
  /** ISO stamp of when it entered `done`. For a task finished before the tracker recorded that, its
   *  last write — normally the completion itself. */
  completedAt?: string;
  origin: 'claude' | 'user';
  /** Short id of the task it is part of. */
  parent?: string;
  /** Archived, not just done. Only sent when the tab asked for archived rows. */
  archived?: true;
}

/** An open embedded question the dashboard can answer while workers keep running. */
export interface BoardQuestion {
  /** The `TaskQuestion.id` — `q` + 6 chars, the ONLY selector the answer page accepts. */
  id: string;
  /** Short id of the task the question is parked on. */
  taskId: string;
  ask: string;
  verify?: string;
  /** ISO timestamp string of when the question was parked (for ordering oldest-first). */
  askedAt?: string;
  /** Short ids of files the task points at whose rows are gone (deleted since). The task's
   *  `attachments` drop them; the question card still names them. Absent when none. */
  missingAttachments?: string[];
}

/** A question the USER answered, with their words — one row of `BoardSnapshot.answeredQuestions`. */
export interface BoardAnsweredQuestion {
  /** The `TaskQuestion.id`. */
  id: string;
  /** Short id of the task it was parked on. */
  taskId: string;
  /** That task's one-liner: a done task is not on `tasks`, so the card cannot look it up there. */
  taskTitle: string;
  ask: string;
  /** The user's answer, verbatim. */
  answer: string;
  /** ISO timestamp of the answer (orders the list newest first). */
  answeredAt?: string;
  /** Set when the answer was retracted as wrong: what it was retracted into. */
  answerRetractedTo?: string;
  /** The files the user sent with the answer. Absent when none. */
  attachments?: BoardTaskAttachment[];
}

/** One thing the USER asked CLAUDE, already answered and still waiting to be acknowledged. */
export interface BoardNote {
  /** The `ClaudeNoteRecord` short id — `n` + 6 chars, the selector the note page accepts. */
  id: string;
  ask: string;
  answer: string;
  /** ISO timestamp string of when Claude answered it (for ordering oldest-first). */
  answeredAt?: string;
  /** The user's own message(s) the note's task was filed from — their question verbatim. Absent
   *  when the note names no task or the task came from no message. */
  messages?: BoardTaskMessage[];
  /** The files those messages carried. Absent when none. */
  attachments?: BoardTaskAttachment[];
}

/** Something a worker found outside its own task and parked for the user (`{"page":"park"}`). */
export interface BoardFinding {
  /** The message short id — the selector the `findings` page accepts. */
  id: string;
  text: string;
  /** What it reports: `bug`, `failing-test`, `leftover`, `improvement` or `other`. */
  kind?: string;
  /** Short id of the task the worker was on when it found this. Absent when it named none. */
  taskId?: string;
  /** That task's one-liner, so the card names it instead of printing a bare id. */
  taskSummary?: string;
  /** ISO timestamp string of when it was parked. */
  foundAt?: string;
  /** The user put it on hold: undecided, but not waiting on them either. */
  held?: boolean;
  /** Context the user added to it, kept apart from the worker's `text`. */
  note?: string;
}

/** A finding already decided — kept on the Findings tab for audit until the webview reloads. */
export interface BoardResolvedFinding extends BoardFinding {
  /** `approved` = sent to triage (by the user or by autoaccept); `dismissed` = dropped. */
  state: 'approved' | 'dismissed';
  /** ISO timestamp string of the decision. */
  resolvedAt: string;
  /** Dismissed only: the reason given, when one was. */
  reason?: string;
  /** Approved only: triage has not processed it and no triage run holds it, so the approval can
   *  still be taken back (`disapproveFinding`). */
  reversible?: boolean;
}

/** One untriaged message on the Tasks view, and whether the user may edit it right now. */
export interface BoardInboxMessage {
  /** The message short id — the selector the `inbox` page accepts. */
  id: string;
  text: string;
  /** `user` = the user's words; `claude` = a finding a worker parked. */
  author: 'claude' | 'user';
  /** `claude` only: still waiting for the user's approval on the Findings tab. */
  awaitingApproval?: boolean;
  /** `claude` only: what the finding reports. */
  kind?: string;
  /** Written on the Guidance tab: triage files it into the topic index, not into tasks. */
  guidance?: true;
  /** `waiting`: editable. `triaging`: a triage run holds it, read-only until taken over.
   *  `held`: the user took it over — editable, and out of triage until sent back. */
  state: 'held' | 'triaging' | 'waiting';
  /** ISO timestamp string of when it was said. */
  createdAt?: string;
  /** The files that came with it, without their bytes. Absent when there are none. */
  attachments?: BoardTaskAttachment[];
}

export interface BoardFindingSettings {
  autoaccept: boolean;
  /** Empty when the user has stated none. */
  policy: string;
}

export interface BoardAgent {
  /** e.g. `guide-worker` / `guide-triage-worker` / `guide-validate-worker` */
  name: string;
  role: WorkerRole;
  alive: boolean;
  briefed: null | string;
  /**
   * The SHORT id of the task this worker is on, when it is on one (a triage worker is on a message
   * instead and has none). It is what the board turns into a link: "what is this worker doing" is
   * only answerable by opening the task, and before this the row printed the id as dead text.
   */
  taskId?: string;
  /** The task's one-line summary, so the row says what the work IS and not only which id it has. */
  taskSummary?: string;
  /**
   * The message a TRIAGE worker was dispatched on — its id and its words. User report,
   * 2026-09-25: the triage lane row said "on the triage page" and nothing about which message it
   * was working on. Absent on task and validate rows. `text` is absent for a worker taken over from
   * a previous window, which knows only the id.
   */
  message?: { id: string; text?: string };
  /** When this worker started, ISO — the board prints how long it has been running. */
  startedAt?: string;
  /**
   * When the run ENDED, ISO — set on `returned`/`failed` and on nothing else, so it is present
   * exactly when `alive` is false.
   *
   * USER REPORT, 2026-09-22: "worker validate done (261s) is not ticking the time". The `(261s)` in
   * `briefed` is the run's final duration, written once by the host and correct forever; the row's
   * only LIVE counter was gated on `alive`, so the instant a worker returned every moving number on
   * its row disappeared and the row froze. This is the stamp the "ended Xs ago" counter ticks
   * against — the duration of a finished run cannot move, but how long ago it finished can.
   */
  endedAt?: string;
  /**
   * The tracker page the worker itself last asked for (`start`, `progress`, `complete`, …). The
   * only line on the row that comes from the WORKER rather than from the host watching it.
   */
  lastStep?: string;
  /**
   * ISO stamp of that last step. With it the board can tell a busy worker from one that has gone
   * quiet — "alive" is a fact about a process, not about progress, and the two came apart badly
   * enough to be reported as lanes "working with nothing happening".
   */
  lastStepAt?: string;
  /** The tracker root this worker runs in. A row from another folder is not painted on this
   *  folder's lanes: the board offers to open that folder instead (`LaneState.elsewhere`). */
  root?: string;
  /** What this run was spawned with — see `SpawnRecord`. Absent until the spawn has happened. */
  spawned?: SpawnRecord;
}

/**
 * WHAT A WORKER RUN WAS ACTUALLY SPAWNED WITH, recorded by the harness at the spawn. A validator
 * checking a spawn-env fix reads this instead of replaying the spawn in a shell it set up itself,
 * which proves what that shell carried and nothing about the harness. It is on the worker's board
 * row and in the run dir as `spawn.json` (`$GUIDE_SPAWN_FILE`), where the worker itself reads it.
 */
export interface SpawnRecord {
  /** The env the backend added to the spawn — for opencode, what `opencodeSpawnEnv()` returned. */
  env: Record<string, string>;
  /** The extension bundle beside the guide CLI the run was handed. `mtime` later than
   *  `hostStartedAt` means it was rebuilt after this window loaded it: the run carries the old code. */
  bundle: { path: string; mtime: null | string; hostStartedAt: string };
}

/**
 * What kind of line this is in the activity feed. `progress`, `finding` and `decision` are the
 * WORKERS' own words (the three things the brief asks them to log); `worker`, `lane` and `system`
 * are the host's observations about the run itself.
 */
export type ActivityKind = 'decision' | 'finding' | 'lane' | 'progress' | 'recipe' | 'system' | 'worker';

/** Who an activity line came from: a worker lane, or the supervisor judging a run. */
export type ActivityLane = WorkerRole | 'supervisor';

/** One timestamped line in the activity feed. See `extension/activity.ts` for where each comes from. */
export interface ActivityEvent {
  /** Stable list key. Not meaningful beyond this session. */
  id: string;
  /** ISO stamp of when it happened — the worker's own stamp for a work-log line. */
  at: string;
  kind: ActivityKind;
  /** The lane it belongs to, when known. Absent = the harness itself, or a line older than lane marks. */
  lane?: ActivityLane;
  /** Short id of the task the line is about, when there is one. The board links it. */
  taskId?: string;
  /**
   * True when NO harness lane has held this task in this session — the line was written by somebody
   * else against the same tracker (a Claude Code / OpenCode session with the plugin, or a worker
   * from a previous window). Without this the feed reads as "the harness did this", which is how a
   * task nobody here is working came to look like the lane's current work.
   */
  external?: boolean;
  /** Painted louder: an automatic recipe revision a failing check drove. */
  loud?: boolean;
  text: string;
}

/**
 * What one lane is doing, as the Board paints it. `paused` and `held` are deliberately separate
 * words for separate things: `paused` is the USER's choice (the start/pause control is off), while
 * `held` is the lane being unable to spawn on its own — an unbound profile, a foreign claim, an
 * exclusive check running in the tree. Painting them the same would tell the user their
 * own switch stopped the lane when in fact the configuration did.
 */
/**
 * WHOSE FOLDER IS THIS WINDOW LOOKING AT — the one state that can block the whole board.
 *
 * Only one editor window may WORK a folder at a time. A second window open on the same folder is
 * two extension hosts with two sets of lanes over one tracker, and until this existed the second
 * one simply worked beside the first without either board saying so. Now the second window's board
 * is blocked, and the only control on it is **Take over**.
 *
 * The rule and the hand-off live host-side in `extension/folder-ownership.ts`; the union is here
 * because the webview paints it and cannot import a module that touches the filesystem.
 */
export const Ownership = {
  /** This window holds the folder. The board paints normally — this is the only unblocked state. */
  owner: 'owner',
  /** Another live window holds it. Blocked, with a **Take over** button and nothing else. */
  blocked: 'blocked',
  /** This window holds it and has been asked to let go: paused, waiting for its worker to finish.
   *  Blocked, and the message says what happened and why — the person here did not press anything. */
  yielding: 'yielding',
  /** This window asked for the folder and is waiting: for the other window to let go, or for the
   *  workers it started to exit. Blocked, and no button — it has already been pressed. */
  waiting: 'waiting',
} as const;
export type Ownership = (typeof Ownership)[keyof typeof Ownership];

/** The board's ownership rollup: what this window is, and the sentence that says why. */
export interface BoardOwnership {
  state: Ownership;
  /** The supervisor's own sentence, written for the person reading the blocked screen. */
  detail: string;
}

export const LanePhase = {
  /** Attached, nothing to do — waiting on the live subscription. */
  idle: 'idle',
  /** One worker is running in this lane. */
  working: 'working',
  /** Cannot spawn without a fix: lane unconfigured, or the attempt cap was reached. */
  held: 'held',
  /** Automatic spawning is switched OFF by the user. */
  paused: 'paused',
  /**
   * BETWEEN RUNS, UNDER A SUPERVISOR'S RULING. The lane's last worker came back having done
   * nothing, the judge ruled on it, and the lane is holding the next spawn for as long as that
   * ruling says. It is NOT idle: there is work, the lane knows which work it is, and it is coming
   * back to it by itself. Painted apart from `idle` because "watching for work" over a lane that
   * has four open tasks reads as a lane that has lost them (reported 2026-09-21).
   */
  supervised: 'supervised',
} as const;
export type LanePhase = (typeof LanePhase)[keyof typeof LanePhase];

/**
 * A LANE WHOSE WORKER HAS GONE QUIET AND IS BEING JUDGED — not a lane of its own.
 *
 * A silent worker used to be killed on a timer, which is a bet that slow means stuck; the
 * productive runs are the slow ones (a full test suite is minutes of silence by itself). Nothing
 * is stopped on a clock any more: when a worker stops talking, the supervisor looks at what it is
 * actually doing — the processes under it, the pages it has called, its own output — and rules.
 *
 * This is that ruling, shown ON the lane the worker holds, because "under supervision" is a state
 * of THAT work and not a fourth lane to read.
 */
export interface LaneSupervision {
  /** When the silence was first noticed (ISO). The row counts up from here. */
  since: string;
  /** How long the worker had been quiet when it was last looked at, in ms. */
  quietMs: number;
  /** The supervisor's own sentence: what it saw and what it decided. */
  note: string;
  /** True while a judge agent is reading the worker's transcript — a ruling is in flight. */
  judging?: boolean;
  /**
   * The worker is ALREADY GONE and what is being judged is the run it left behind (it came back
   * having done nothing). There is no silence to count here, so the row says the worker has
   * returned instead of printing a quiet timer for a process that no longer exists.
   */
  ended?: boolean;
}

export interface LaneState {
  /** The user's start/pause switch: true = no new worker will be spawned in either lane. */
  paused: boolean;
  /**
   * True while paused AND a worker that was already running has not returned yet. Pause never
   * kills a worker mid-edit — it stops the NEXT one — and the Board has to say so, or a worker
   * still on screen after pressing pause reads as the button not working.
   */
  finishing: boolean;
  /**
   * True from the moment "Stop workers" is pressed until the last worker process is actually gone.
   * The button is a request to the OS, not an instant: a SIGTERM'd worker takes as long as it takes
   * to unwind. The board has to hold the control disabled and say "stopping" for exactly that
   * window, or a worker still on screen reads as a button that did nothing.
   */
  stopping?: boolean;
  /** Worker processes this host can still see running — what `stopping` is waiting to reach zero. */
  workersAlive?: number;
  /**
   * Workers spawned by ANOTHER extension host (a window that was reloaded or is still open
   * elsewhere) that are still running against this tracker. Zero means the "Stop other sessions"
   * control is not rendered at all: a button for a situation that does not exist is noise, and
   * this one signals processes no lane on this board can account for.
   */
  foreignWorkers?: number;
  /**
   * Workers still running in OTHER folders, one entry per folder — left running when the board was
   * switched away from them. They are not counted above and no stop control here reaches them: the
   * board offers to open their folder, where they can be watched and stopped. A folder already
   * open as a tab is left out: its tab is the way there.
   */
  elsewhere?: { dir: string; workers: number }[];
  task: LanePhase;
  triage: LanePhase;
  /**
   * The validate lane — a lane in its own right since 2026-09-16, not a step inside `task`. It runs
   * concurrently with the task lane (one validates the finished task while the other starts the
   * next one), so its phase genuinely differs from `task`'s and the Board paints its own row.
   */
  validate: LanePhase;
  /** Task ids handed to the validate lane and not yet validated, the running one included. The
   * validate row prints it, because an idle-looking lane with a backlog behind it reads as done. */
  validatePending?: number;
  /**
   * THE SUPERVISOR'S OWN SENTENCE for a lane that is not working, per lane, as it was logged —
   * "no task worker could be started for task:x — the task lane has no profile bound", "4 open
   * tasks, none servable: 3 parked on a question", "task:x came back having done nothing — the
   * supervisor ruled …". Absent only while the lane is working or paused.
   *
   * It is sent because the board otherwise had ONE hardcoded sentence for `held` ("bind it to a
   * profile"), which explained a held lane with a cause that had not happened: the observed hold
   * was the attempt cap, on a lane whose profile was bound and whose workers had been running.
   * Widened past `held` on 2026-09-21 for the same reason one step on: an idle lane with a
   * backlog behind it has to say what it is waiting for, not just that it is waiting.
   */
  laneReason?: { task?: string; triage?: string; validate?: string };
  /**
   * PARALLEL TASK LANES. ON: each task lane with its task, and the weave lane that lands their
   * changes one at a time. OFF: the board shows the single task lane, plus why parallel cannot
   * work here when an impossible-verdict holds. Absent = folder has no parallel state (reads OFF).
   */
  parallel?: ParallelView;
  /**
   * ACCOUNTS OUT OF BUDGET RIGHT NOW, soonest reset first — empty/absent when none are.
   *
   * On the board this is not an error: it is a clock. A capped account is coming back at a stated
   * time, by itself, with nothing wrong with the work — so the row says which account, until when,
   * which lanes are waiting on it, and what (if anything) is running in its place. That last part
   * is the difference between this and every other "lane not working" surface: a fallback is only
   * ever run because the user configured it, so the board names it rather than hiding it.
   */
  limits?: LimitView[];
  /**
   * EACH LANE'S CHAIN, walked — the steps this lane tried, ending at the one it runs. See
   * `ChainStepView`. Absent for a lane with no chain, which is a lane that runs nothing.
   */
  chains?: { task?: ChainStepView[]; triage?: ChainStepView[]; validate?: ChainStepView[] };
  /**
   * Per-lane "under supervision" — present only while that lane's worker is silent and the
   * supervisor is judging it. Absent the moment the worker speaks again or returns. See
   * `LaneSupervision`: deliberately NOT a lane row of its own.
   */
  supervised?: { task?: LaneSupervision; triage?: LaneSupervision; validate?: LaneSupervision };
  /**
   * Epoch ms since which the model API has been unreachable — the last worker run died on a
   * network error. Absent while runs get through. The lanes retry by themselves meanwhile, so the
   * board says Offline instead of painting each failed run as an error (`network-down.ts`).
   */
  offline?: number;
  waitingAgent: null | string;
  /**
   * What pressing "Continue work" would pick up FIRST, so the action can say what it will do
   * instead of being a bare switch. The task half is the task lane's own `pickServable` rule —
   * RESUME an in-progress task before walking the open backlog — so a task the tracker is already
   * holding is named here rather than being silently skipped in favour of the next open leaf.
   * `messages` is the count of unprocessed messages the triage lane would take. Null task + zero
   * messages = nothing to continue, and the board says so.
   *
   * `resuming` says which of the two halves produced it, because "carry on where a stopped worker
   * left off" and "start the next thing" are different promises to make on a button.
   */
  nextUp?: {
    taskId: null | string;
    taskSummary: null | string;
    resuming?: boolean;
    messages: number;
  };
}

/** See `LaneState.parallel`. */
export interface ParallelView {
  on: boolean;
  /** Reason recorded that parallel cannot work in this project. */
  impossible?: string;
  /** Why only one task lane runs: the setting, or the capacity check's failure. */
  /** Task lanes the setting asks for; the board edits it. */
  wanted?: number;
  /** Task lanes open now (capacity): one card per lane on the flow. */
  lanes?: number;
  lanesWhy?: string;
  /** One entry per task lane running now. */
  /** startedAt: ISO time this lane's current task was dispatched. */
  taskLanes: { taskId: string; summary?: string; startedAt?: string }[];
  weave: {
    /** Tasks waiting to land, oldest first. */
    queue: string[];
    /** Task the weave lane is on: a clean landing, or a conflict being resolved and reviewed. */
    current?: { taskId: string; kind: 'landing' | 'resolution' };
    /** Tasks held on a user question. */
    held: string[];
    /** The question holding them. */
    question?: { ask: string; tasks: string[] };
  };
}
