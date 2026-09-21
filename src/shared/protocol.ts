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

/** Worker roles a profile can be bound to, and the lanes the dashboard can spawn. */
export type WorkerRole = 'task' | 'triage' | 'validate';

/**
 * How hard a model should think, in the level names the BACKEND itself reports — never a fixed
 * union: Claude Code calls these `--effort` levels (`low`…`max`, per model), while opencode calls
 * them model `variants` and every model reports its own set (`minimal`, `thinking`, `none`, …).
 * A level is only ever offered when the model reported it (see `ModelInfo.effortLevels`).
 */
export type EffortLevel = string;

/** What engine the profile's workers run through. */
export type ProfileBackend = 'claude' | 'opencode';

/**
 * A provider account this extension may run workers as. No secrets are stored by the extension:
 * `claude` runs through the official CLI with a signed-in Claude Code credential profile
 * (`claude -p --profile <name>`); `opencode` runs through the installed opencode CLI and its own
 * auth (`opencode run`).
 */
export interface Profile {
  /**
   * The account's stable id (`claude:default`, `claude:<credential-profile>`, `opencode`), DERIVED
   * from the account — never typed by the user. It stays the join key for `RoleBinding.profile` and
   * `progressHarness.activeProfile`, which is exactly why it is the id and not the email: an email
   * is a label that can change, and a binding pointing at a renamed key would stop resolving.
   * Profiles stored before profiles were account-bound keep whatever name they were given (see
   * `adoptStoredProfile`).
   */
  name: string;
  backend: ProfileBackend;
  /** Claude config directory this profile runs as — the value of `CLAUDE_CONFIG_DIR` for its
   *  workers (`''` = the CLI's own default config, i.e. the account it is signed in as right now).
   *  Only for `claude`. This is the ONLY mechanism the installed CLI has for a second account:
   *  there is no `--profile` flag (running one prints `unknown option '--profile'`). */
  claudeConfigDir?: string;
  /** Model ids this profile offers to the per-role pickers. Empty = the CLI's live roster, which is
   *  the normal case now: model and effort are per-lane settings, not part of profile identity. */
  models: string[];
  /** The account identity this profile runs as, as the CLI reports it (email, or the opencode
   *  sign-in's label). Display only — `name`/`claudeProfile` are what resolve and run. */
  account?: string;
}

/**
 * One account this machine can run workers as, discovered — not configured. The Profiles surface is
 * built entirely out of these: one group per DETECTED CLI, one row per account inside it.
 *
 * The two backends report different things and this type does not flatten the difference: `claude`
 * rows carry a real user identity (email) and a `claudeProfile` to run with, while `opencode` has
 * exactly one row because its auth store holds provider credentials and no user account at all.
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
  /** Claude config directory to run as — the `CLAUDE_CONFIG_DIR` value (`''` = the CLI's own
   *  default config). claude only. */
  claudeConfigDir?: string;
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
}

/** Which profile (+ which of its models) does a given kind of work. */
export interface RoleBinding {
  role: WorkerRole;
  profile: string;
  model?: string;
  /** Effort level for this stage's workers (claude `--effort <level>`, opencode `--variant
   *  <level>`); unset = the CLI's default. Only ever one of the bound model's own levels. */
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

/** Models offered by one backend we actually profiled, plus where they came from. */
export interface ModelChoice {
  backend: ProfileBackend;
  /** `cli` = read from the installed CLI (claude/opencode); `fallback` = CLI unreachable, annotated sample. */
  source: 'cli' | 'fallback';
  /** Exactly where this roster came from, in the user's words — shown on the dashboard so nobody
   *  has to guess whether they are looking at live models or the built-in sample. */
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
export type WebviewIntentBody =
  | { type: 'acknowledgeNote'; noteId: string }
  /**
   * The USER has read a RESOLVED question's answer and wants it off the answered list. The mirror
   * of `acknowledgeNote` for the other direction. Never a delete — the host routes it through the
   * `question` step page, whose read-back route (`acknowledge` with no task) shows the row still
   * there afterwards.
   */
  | { type: 'acknowledgeQuestion'; questionId: string; taskId: string }
  /**
   * The USER adds context to a task from the dashboard — the mid-flight half of it especially:
   * a task nobody has started reads its notes when it is dispatched, and a task somebody IS
   * executing gets the note pushed into the running worker (see `StepState.fromUser` in the
   * tracker's `step.ts`, which is what makes the notice fire for a caller that is not a lane).
   */
  | { type: 'addClaudeAccount' }
  | { type: 'addTaskContext'; taskId: string; note: string }
  | { type: 'boot' }
  | {
      type: 'createTask';
      ask: string;
      verify?: string;
      summary?: string;
      /** Images pasted into the capture box. Absent/empty on an ordinary typed task. */
      attachments?: CaptureAttachment[];
    }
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
   * The USER changes where a task sits in the queue, by naming the task it should land NEXT TO —
   * never an absolute rank. The webview sends the neighbour because the ANCHOR is what the reader
   * acted on ("above this one"), and the tracker's ranks are midpoints nobody should have to know.
   * Exactly one of `before`/`after` is set. Routed through the `prioritize` step page, so a move
   * also gives the anchor a mark if it had none — see `prioritizeTask`.
   */
  | { type: 'lookAgain'; role: WorkerRole }
  | { type: 'moveTask'; taskId: string; before?: string; after?: string }
  | { type: 'parkAnswer'; taskId: string; questionId: string; answer: string }
  | { type: 'pickOpencode' }
  | { type: 'refreshAccounts' }
  | { type: 'removeClaudeAccount'; accountId: string }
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
  | {
      type: 'setRoleBinding';
      role: WorkerRole;
      profile: string;
      model?: string;
      effort?: EffortLevel;
    }
  | { type: 'setTrackerRoot'; dir: string }
  /** "Sign in again": run the browser sign-in for an account that ALREADY exists, in its own
   *  config directory. The same flow as adding one, minus making the directory — this is what a
   *  logged-out account needs, and without it the only way back in was to add a second account
   *  with the same name or to open a terminal. */
  | { type: 'signInAccount'; accountId: string }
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

/** Host -> webview state pushes. */
export type HostMessage =
  | { type: 'error'; message: string }
  /**
   * ONE INTENT, FINISHED. `ok` carries no payload on purpose: what changed arrives as a snapshot
   * like any other change, and duplicating it here would be a second, drifting source of truth.
   * A failure carries the message the tracker page itself printed — the user acted, so the reason
   * it did not happen is theirs to read, not the output channel's.
   */
  | { type: 'intentFailed'; id: string; message: string }
  | { type: 'intentSettled'; id: string }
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
  | { type: 'snapshot'; payload: BoardSnapshot; version?: number };

/**
 * Everything the dashboard needs to render, in one serialisable object. This is the reactive
 * source of truth for the UI; it is rebuilt and pushed whenever the tracker or agent world
 * changes.
 */
export interface BoardSnapshot {
  connected: boolean;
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
  /** Sticky host-side health message (e.g. missing SurrealDB binary, daemon timeout). Null when healthy. */
  error?: null | string;
  counts: BoardCounts;
  tasks: BoardTask[];
  questions: BoardQuestion[];
  /** Answers CLAUDE owes the USER (Mechanism B, the `claude_note` table) that the user has not
   *  acknowledged yet — the INVERSE direction from `questions`. Acknowledging one takes it off
   *  this list without deleting the row. */
  notes: BoardNote[];
  /** Questions ALREADY RESOLVED — the user's own answers and workers' evidence-backed settlements
   *  — that the user has not acknowledged yet. The other end of a question's life from
   *  `questions`: that list is a queue to work, this one is a feed to read. Capped (see
   *  `answeredQuestionsMore`) because the tracker carries hundreds of historical resolutions. */
  answeredQuestions: BoardAnsweredQuestion[];
  /** How many more answered-unacknowledged questions exist beyond the ones in
   *  `answeredQuestions`. Zero = the list is complete. */
  answeredQuestionsMore: number;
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
    model: string;
    /** Configured worker profiles (selected model ids, account labels — never credentials). */
    profiles: Profile[];
    /** Who does which kind of work. */
    roles: RoleBinding[];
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
    /** Whether the opencode binary resolves on this machine. */
    opencodeAvailable: boolean;
    /** Resolved path to the opencode binary (automatic lookup or the user-picked one); null when missing. */
    opencodePath: null | string;
    /** Whether the dedicated validate pass is enabled (a `validate` role is bound). */
    validateEnabled: boolean;
    /** Automatic gate watcher on (work spawns without pressing buttons). */
    watchEnabled: boolean;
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
  /** The precedence rank AS PRINTED (2 decimals) — a label, never an ordering key. */
  priority?: string;
  /**
   * The same rank UNROUNDED, which is what any list of these must sort on. `prioritizeTask` places
   * a task at the MIDPOINT between its neighbours, so a few reorders into one gap produce ranks
   * like 0.0078 that `priority` prints identically as "0.01" — sorting the printed form would tie
   * them and the reorder buttons would appear to do nothing. Absent = unprioritized.
   */
  rank?: number;
  linked?: number;
  files?: number;
  createdAt?: string;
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
}

/** One thing the USER asked CLAUDE, already answered and still waiting to be acknowledged. */
export interface BoardNote {
  /** The `ClaudeNoteRecord` short id — `n` + 6 chars, the selector the note page accepts. */
  id: string;
  ask: string;
  answer: string;
  /** ISO timestamp string of when Claude answered it (for ordering oldest-first). */
  answeredAt?: string;
}

/**
 * One question whose decision is already made, waiting to be READ. `answer` is the user's own
 * words; `settled` is what recorded evidence determined, written by a worker — they are kept
 * apart here exactly as they are in the tracker, so no surface can render an agent's reasoning as
 * something the user said.
 */
export interface BoardAnsweredQuestion {
  /** The `TaskQuestion.id` — `q` + 6 chars, the selector the acknowledge route accepts. */
  id: string;
  /** Short id of the task the question is parked on. */
  taskId: string;
  ask: string;
  /** The USER's answer, verbatim. Absent when the question was settled rather than answered. */
  answer?: string;
  /** The resolution recorded EVIDENCE determined. Absent when the user answered. */
  settled?: string;
  /** What determined `settled` — present whenever `settled` is. */
  settledBy?: string;
  /** ISO timestamp of the resolution (the answer's, else the settlement's), for newest-first
   *  ordering. */
  resolvedAt?: string;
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
  /** When this worker started, ISO — the board prints how long it has been running. */
  startedAt?: string;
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
}

/**
 * What kind of line this is in the activity feed. `progress`, `finding` and `decision` are the
 * WORKERS' own words (the three things the brief asks them to log); `worker`, `lane` and `system`
 * are the host's observations about the run itself.
 */
export type ActivityKind = 'decision' | 'finding' | 'lane' | 'progress' | 'system' | 'worker';

/** One timestamped line in the activity feed. See `extension/activity.ts` for where each comes from. */
export interface ActivityEvent {
  /** Stable list key. Not meaningful beyond this session. */
  id: string;
  /** ISO stamp of when it happened — the worker's own stamp for a work-log line. */
  at: string;
  kind: ActivityKind;
  /** The lane it belongs to, when the host knew one. */
  lane?: WorkerRole;
  /** Short id of the task the line is about, when there is one. The board links it. */
  taskId?: string;
  /**
   * True when NO harness lane has held this task in this session — the line was written by somebody
   * else against the same tracker (a Claude Code / OpenCode session with the plugin, or a worker
   * from a previous window). Without this the feed reads as "the harness did this", which is how a
   * task nobody here is working came to look like the lane's current work.
   */
  external?: boolean;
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
   * Per-lane "under supervision" — present only while that lane's worker is silent and the
   * supervisor is judging it. Absent the moment the worker speaks again or returns. See
   * `LaneSupervision`: deliberately NOT a lane row of its own.
   */
  supervised?: { task?: LaneSupervision; triage?: LaneSupervision; validate?: LaneSupervision };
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
