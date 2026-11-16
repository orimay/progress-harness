<script setup lang="ts">
  import { tv } from 'tailwind-variants';
  import { STATUS_DOT, STATUS_PILL, STATUS_TEXT } from '../status-palette';
  import { computed } from 'vue';
  import { HEADING, PROSE_MEASURE, SURFACE } from '../hierarchy';
  import {
    type BoardAgent,
    type BoardCounts,
    type BoardTask,
    LanePhase,
    type LaneState,
    type WorkerRole,
  } from '../../shared/protocol.ts';
  import { boardReady, NOT_READ_TITLE } from '../boot';
  import { now } from '../clock';
  import { BUSY_TITLE, controlKey, isAnyBusy, isBusy } from '../in-flight';
  import { openTask } from '../nav';
  import IdChip from './IdChip.vue';
  import { clockAt, countdown, shortModel } from '../off-models';
  import RetryModelButton from './RetryModelButton.vue';
  import {
    endedFor,
    endedTitle,
    heldTitle,
    LANE_COPY,
    laneAgents,
    laneQueue,
    LOOK_AGAIN_TITLE,
    offBoardTaskTitle,
    quietFor,
    quietTitle,
    ROLE_TITLE,
    runningFor,
    stateLabel,
    taskLinkTitle,
    workerAliveTitle,
  } from '../useBoard';
  import { elsewhereCopy, workersRunningText, workerTally } from '../worker-count';

  /**
   * "IS ANYTHING HAPPENING RIGHT NOW?" — the first question anyone opening this panel has, and
   * before this redesign the board answered it in three places that had to be read together: a
   * `Lane` caption with two `task · paused` pills, a separate Workers heading further down, and a
   * pair of buttons between them.
   *
   * They are one panel now, because they are one fact. Each lane row says what that lane is FOR
   * before it says what state it is in, and the worker holding the lane is shown ON the lane it
   * holds instead of in a detached list. The one action that starts or stops everything sits at
   * the top of the panel, labelled with what it will actually do next.
   *
   * Behaviour is unchanged: the same two emits the old `LanePanel` had, with the same meanings.
   */
  const props = defineProps<{
    lane: LaneState;
    agents: BoardAgent[];
    tasks: BoardTask[];
    counts: BoardCounts;
  }>();

  const emit = defineEmits<{
    setPaused: [boolean];
    stopWorkers: [];
    stopOtherSessions: [];
    /** Switch the board to the folder a worker is still running in — see `elsewhere`. */
    openRoot: [string];
    /** One held lane is told to forget its attempt counts and re-select — see `LOOK_AGAIN_TITLE`. */
    lookAgain: [WorkerRole];
    /** Set how many task lanes run at once (writes the taskLanes setting). */
    setTaskLanes: [number];
    /** Drop the hold on one off model (`model` empty = the whole account) — see `RetryModelButton`. */
    retryModel: [{ profile: string; model: string }];
  }>();

  /**
   * ONE count for the whole panel — the status line, the pause button and the stop button used to
   * count workers from two different sets and disagree out loud. See `worker-count.ts`.
   */
  const tally = computed(() =>
    workerTally({
      foreignWorkers: props.lane.foreignWorkers,
      rowsAlive: props.agents.filter(a => a.alive).length,
      workersAlive: props.lane.workersAlive,
    }),
  );

  /** Everything running against this tracker — the thing "Stop workers" is aimed at: it signals
   *  every claim in the registry, this window's and another window's alike. */
  const stopTarget = computed(() => tally.value.total);

  /** Worker PROCESSES another window of this extension left running here. Only these can be
   *  signalled; a claim with no registry entry (a plugin session, or a worker that was stopped)
   *  can only have its task handed back. */
  const foreignWorkers = computed(() => tally.value.foreign);

  const stopLabel = computed(() =>
    props.lane.stopping
      ? `Stopping${stopTarget.value > 0 ? ` (${stopTarget.value} left)` : '…'}`
      : `Stop ${stopTarget.value} worker${stopTarget.value === 1 ? '' : 's'} now`,
  );

  /**
   * "Pause" and "Stop" are SYNONYMS in English, and these two buttons sit side by side doing two
   * different things to the worker that is running RIGHT NOW: pause lets it finish, stop ends it.
   * Reported as "not sure what the difference between pause and stop" — and rightly, because the
   * difference only existed in the hover text. Both faces now name the fate of the running worker,
   * which IS the difference; with nothing running there is no fate to name, so it says what pause
   * does on its own instead.
   */
  const pauseLabel = computed(() =>
    tally.value.here > 0
      ? `Pause — let ${tally.value.here === 1 ? 'it' : `all ${tally.value.here}`} finish`
      : 'Pause — start no new workers',
  );

  // Pause is about THIS window's lanes, so it counts this window's workers: a worker another
  // session is running is not something this button lets finish, and naming it here is what made
  // "let all 2 finish" appear over "1 worker is running".
  const pauseTitle = computed(() =>
    tally.value.here > 0
      ? `Stop spawning new workers in every lane. The ${tally.value.here === 1 ? 'worker' : `${tally.value.here} workers`} running right now ${tally.value.here === 1 ? 'is' : 'are'} left to finish — pause never interrupts work mid-edit. To end ${tally.value.here === 1 ? 'it' : 'them'} now, use the Stop button beside this one.`
      : 'Stop spawning new workers in every lane. Nothing is running, so nothing is interrupted.',
  );

  const stopTitle = computed(() =>
    props.lane.stopping
      ? 'Asked every worker to stop (SIGTERM) and waiting for the processes to go. Nothing is killed harder than that: a worker cut off between an edit and the tracker page that records it would lose the work it just did.'
      : 'End the workers that are running right now, and pause the lanes so nothing replaces them. Each one is asked to stop — what it already recorded on its task stays, and the task goes back to the pool for the next worker.',
  );

  /**
   * MID-CLICK, PER BUTTON. Each of these three acts is a separate write, so each gets its own key
   * (`in-flight.ts`) — stopping the workers must not grey out the pause button beside it.
   *
   * The key is derived from the intent the PARENT sends (`BoardTab` turns each emit into one
   * intent), which is why it is written here as the intent type rather than as a local flag: the
   * store marks the same key when the click lands.
   */
  const pausedBusy = computed(() => isBusy(controlKey('setPaused')));
  const stopBusy = computed(() => isBusy(controlKey('stopWorkers')));
  const othersBusy = computed(() => isBusy(controlKey('stopOtherSessions')));
  const lanesBusy = computed(() => isBusy(controlKey('setTaskLanes')));
  /** A whole number of at least 1 from the lane-count input, or nothing when it reads otherwise. */
  function onLaneCount(e: Event): void {
    const n = Number((e.target as HTMLInputElement).value);
    if (Number.isInteger(n) && n >= 1 && n !== props.lane.parallel?.wanted) emit('setTaskLanes', n);
  }
  const switching = computed(() => isAnyBusy('setTrackerRoot'));

  /** Workers in other folders, one row per folder — offered as that folder, never as a stop. */
  const elsewhere = computed(() =>
    (props.lane.elsewhere ?? []).map(group => ({ dir: group.dir, ...elsewhereCopy(group) })),
  );

  const uiFn = tv({
    slots: {
      // THE BOARD TAB'S ONE FOCAL POINT. Is anything running, and the single control that
      // starts or stops it — the only question on the tab that ends in an action, and the only
      // panel here on the lead rung. It read as the third of four identical cards before, so the
      // one button that does anything had no more pull than a folder path above it.
      panel: SURFACE.lead,
      head: 'flex items-baseline gap-2 flex-wrap',
      // Sentence case in primary text, not the uppercase caption every other panel uses: this is
      // the screen's title, and the rung below it has to look subordinate to it.
      title: HEADING.lead,
      status: 'text-[13px] font-medium',
      actions: 'flex gap-2 flex-wrap items-center',
      // NOT `shrink-0`, and NOT one line. The primary button's label carries a task summary, and a
      // long summary used to push the button past the panel edge — a nowrap pill wider than its
      // own container. It wraps inside the panel now and never grows past it.
      button:
        'rounded-lg text-xs font-medium px-3 py-1.5 min-w-0 max-w-full text-left whitespace-normal break-words disabled:opacity-40 disabled:cursor-not-allowed',
      // A READING MEASURE ON EVERY 11px LINE BELOW. This panel is the widest thing on the board
      // and the only one whose captions are full sentences, so uncapped they ran the whole 1214px
      // of it: the paused hint measured 203 characters on ONE line at the smallest size on the
      // screen, and the eye had nothing to come back to. Reported 2026-09-23.
      hint: `text-[11px] text-zinc-400 ${PROSE_MEASURE}`,
      // Gray, the `disabled` hue: this is a paused lane, and paused is the user's own switch.
      finishing: `text-[11px] text-zinc-300 ${PROSE_MEASURE}`,
      /** A `held` lane's sentence — yellow, the `blocked` hue its pill wears. */
      reason: `text-[11px] ${STATUS_TEXT.blocked} ${PROSE_MEASURE}`,
      /** The same line for a lane that is not FAULTED — under supervision, or idle with a backlog
       *  it cannot serve. Yellow there would read as blocked on a lane that is working correctly. */
      calmReason: `text-[11px] text-zinc-400 ${PROSE_MEASURE}`,
      lanes: 'space-y-2',
      lane: 'rounded-lg border border-zinc-800/70 bg-zinc-950/40 px-3 py-2 space-y-1 min-w-0',
      laneHead: 'flex items-center gap-2 flex-wrap',
      laneLabel: 'text-[13px] font-medium text-zinc-200',
      /** THE RUNNING CLOCK'S FIXED PLACE: the right end of the lane's own head line, beside
       *  "Task lane" / "Triage lane". Pushed there with `ml-auto` so it lands in the same spot on
       *  every lane whatever the row below it says. */
      laneQueue: 'text-[11px] tabular-nums',
      laneElapsed: 'ml-auto shrink-0 text-[11px] text-zinc-400 tabular-nums',
      does: `text-[11px] text-zinc-400 ${PROSE_MEASURE}`,
      pill: 'inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium border whitespace-nowrap',
      // WRAPS, AND THE TASK SITS AT THE END. What the row is FOR is the worker and what it is
      // doing; which task that is answers the next question, so it is pushed to the right of both
      // (`ml-auto` on the chip) instead of squeezing between them — and when the panel is too
      // narrow for one line (the sidebar view, always) the chip takes a line of its own rather
      // than truncating to nothing. Reported 2026-09-19: the task was often simply not visible.
      worker: 'flex flex-wrap items-center gap-x-2 gap-y-1 min-w-0 text-[11px] text-zinc-400',
      subLanes: 'flex flex-col gap-1 border-l-2 border-sky-700/60 pl-2',
      subLane: 'rounded border border-zinc-800 bg-zinc-900/40 px-2 py-1',
      dot: 'w-2 h-2 rounded-full shrink-0',
      workerName: 'font-mono text-zinc-300 shrink-0',
      // THE MEASURE GOES ON THE ROW'S PROSE, NOT ON THE ROW. `worker` is a flex line whose task
      // chip is pushed right with `ml-auto`; capping the line itself would drag that chip into the
      // middle of a 1188px lane and undo the 2026-09-19 fix. These children carry it instead, so
      // no 11px line runs long and the row keeps its shape.
      brief: `min-w-0 truncate ${PROSE_MEASURE}`,
      taskLink: `ml-auto min-w-0 truncate text-left text-zinc-200 hover:text-sky-300 underline underline-offset-2 decoration-zinc-700 ${PROSE_MEASURE}`,
      /** The same chip when the Tasks tab cannot show that task: printed, and not clickable. */
      offBoardTask: `ml-auto min-w-0 truncate font-mono text-zinc-400 ${PROSE_MEASURE}`,
      doing: `min-w-0 truncate text-zinc-300 ${PROSE_MEASURE}`,
      /** The message a triage worker is on, in the task chip's place: there is no task yet. */
      message: `ml-auto min-w-0 truncate text-zinc-200 ${PROSE_MEASURE}`,
      /** A task filed from that message, after it on the same line. */
      filedTask: `min-w-0 truncate text-left text-zinc-200 hover:text-sky-300 underline underline-offset-2 decoration-zinc-700 ${PROSE_MEASURE}`,
      quiet: 'shrink-0 text-amber-300',
      sentBack: 'shrink-0 text-amber-300',
      supervision: `text-[11px] ${STATUS_TEXT.supervised} ${PROSE_MEASURE}`,
      /** THE CAPPED-ACCOUNT BLOCK. Yellow, the `blocked` hue, and not rose: an account out of
       *  budget is a clock, not a fault — it comes back at a stated time with nothing wrong with the
       *  work, and red here would read as "something broke" on the one situation that fixes itself. */
      limits: 'space-y-1 rounded-lg border border-yellow-500/30 bg-yellow-500/5 px-3 py-2',
      limitHead: `text-[11px] font-medium ${STATUS_TEXT.blocked} ${PROSE_MEASURE}`,
      limitList: 'list-disc space-y-0.5 pl-4',
      limitRow: `text-[11px] text-zinc-400 ${PROSE_MEASURE}`,
      limitWhen: 'block pl-3',
      limitClock: 'font-medium tabular-nums text-yellow-200',
      limitBlocked: `list-none text-[11px] text-zinc-400 ${PROSE_MEASURE}`,
      /** THE LANE'S CHAIN, one chip per step, wrapping on a narrow panel rather than truncating —
       *  a chain the reader can only half see answers none of the questions it exists for. */
      chain: 'flex flex-wrap items-center gap-x-1 gap-y-1 text-[11px] min-w-0',
      chainStep:
        'inline-flex items-center gap-1 rounded-full border px-2 py-0.5 whitespace-nowrap max-w-full',
      chainPair: 'font-mono truncate',
      chainItem: 'inline-flex items-center gap-x-1 min-w-0 max-w-full',
      chainArrow: 'text-zinc-450 shrink-0',
      unattended: 'space-y-1 border-t border-zinc-800/70 pt-2',
    },
    variants: {
      /**
       * THE THREE COLOURS THE CHAIN IS READ BY — user ruling, 2026-09-25: "showing in colors
       * disabled, timeout (with time) and active". Green is the step that RUNS, yellow is a clock
       * (a cap comes back by itself, so it is never red), gray is the user's own switch — off is a
       * choice, not a fault. The states that DO need a person (signed out, a dead run, a model that
       * cannot do the work, a step naming nobody) are red, because each one stays put until
       * somebody acts. All from `status-palette.ts`, so a chain chip matches every other status.
       */
      step: {
        running: { chainStep: STATUS_PILL.active },
        cap: { chainStep: STATUS_PILL.blocked },
        switchedOff: { chainStep: STATUS_PILL.disabled },
        signedOut: { chainStep: STATUS_PILL.fault },
        runFailed: { chainStep: STATUS_PILL.fault },
        capability: { chainStep: STATUS_PILL.fault },
        missing: { chainStep: STATUS_PILL.fault },
      },
      tone: {
        working: { pill: STATUS_PILL.active, status: STATUS_TEXT.active },
        // `held` = the lane cannot start a worker: blocked, not broken — no hold is permanent.
        held: { pill: STATUS_PILL.blocked, status: STATUS_TEXT.blocked },
        // `paused` = the user switched spawning off: disabled.
        paused: { pill: STATUS_PILL.disabled, status: STATUS_TEXT.disabled },
        idle: { pill: STATUS_PILL.neutral, status: STATUS_TEXT.neutral },
        supervised: { pill: STATUS_PILL.supervised, status: STATUS_TEXT.supervised },
      },
      intent: {
        resume: { button: 'bg-emerald-800 hover:bg-emerald-700 text-zinc-100' },
        primary: { button: 'bg-sky-800 hover:bg-sky-700' },
        secondary: { button: 'bg-zinc-700 hover:bg-zinc-600' },
        stop: {
          button:
            'bg-rose-800 hover:bg-rose-700 disabled:bg-zinc-800 disabled:text-zinc-400 disabled:cursor-progress',
        },
      },
      alive: {
        true: { dot: STATUS_DOT.active },
        false: { dot: STATUS_DOT.disabled },
      },
      // THE DOT SAYS WHAT THE PILL SAYS. A lane under supervision is painted violet on its pill
      // and its status line; the worker's own dot stayed alive-green (or grey), so the one place
      // the eye lands first — the row of the worker being judged — was the one place that did not
      // show it. Declared after `alive` so its colour wins the merge. Reported 2026-09-21.
      supervised: {
        true: { dot: STATUS_DOT.supervised },
        false: {},
      },      // An empty queue is quiet, a backlog is read at a glance.
      empty: {
        true: { laneQueue: 'text-zinc-450' },
        false: { laneQueue: 'font-medium text-zinc-200' },
      },
    },
    defaultVariants: { tone: 'idle', intent: 'secondary', alive: true, supervised: false },
  });

  const ui = uiFn();

  /** The first line of the message a triage worker is on, quoted; its id when the words are not
   *  known (a worker taken over from a previous window). */
  function messageLine(m: { id: string; text?: string }): string {
    const line = m.text?.split('\n').map(l => l.trim()).find(Boolean);
    return line ? `“${line}”` : `message ${m.id.replace(/^message:⟨?|⟩$/g, '')}`;
  }

  function messageTitle(m: { id: string; text?: string }): string {
    const id = m.id.replace(/^message:⟨?|⟩$/g, '');
    return m.text
      ? `The message this worker is triaging (${id}):\n\n${m.text}`
      : `This worker is triaging message ${id}. It was taken over from a previous window, which did not pass on the message's words.`;
  }

  /** One sentence per phase, so a status word never has to be guessed at. `held` and `paused` are
   *  different situations and get different explanations: one needs a fix, the other is a switch. */
  const PHASE_TITLE: Record<LanePhase, string> = {
    idle: 'Attached and watching — this lane is running, there is just nothing for it to pick up right now.',
    working:
      'A worker is running in this lane right now. It finishes its task before the lane takes another.',
    held: heldTitle(),
    paused:
      'Automatic spawning is switched off for this lane — press the Continue work button above to start it.',
    supervised:
      'This lane’s last worker came back having done nothing, and the supervisor is deciding what the next one gets — a handoff note on the task, the task broken into parts, or a question for you. The lane is not idle and it has not lost the work: it picks it back up the moment the ruling lands.',
  };

  /** The phase word as it is PAINTED. `paused`/`idle` are this tool's words; these are the user's.
   *  `paused` is NOT painted "stopped": that is the word on the button beside it that ends running
   *  workers, and a paused lane has not ended anything — it just starts nothing new. */
  const PHASE_LABEL: Record<LanePhase, string> = {
    idle: 'watching for work',
    working: 'working',
    held: 'cannot start',
    paused: 'starting nothing new',
    supervised: 'under supervision',
  };

  /**
   * ONE WORD PER CHAIN STEP that needs a person, in the reader's language rather than the walk's.
   * `running` and `cap` have none: user ruling, 2026-10-01 — the chain is the fallback ORDER, and
   * the cap with its clock is said once, in the warning list above the lanes. Their colour carries
   * them and the hover gives the clock.
   */
  const STEP_NOTE: Record<string, string> = {
    switchedOff: 'switched off',
    signedOut: 'signed out',
    runFailed: 'did not answer',
    capability: 'cannot do this work',
    missing: 'account not in use',
  };

  const STEP_TITLE: Record<string, string> = {
    running: 'This is the step the lane runs. Everything above it was tried first and stepped over.',
    cap: 'Out of budget until the time shown. The lane stepped over it and comes back to it by itself when the cap lifts — nothing is lost and nothing needs pressing.',
    switchedOff:
      'You switched this off — either the whole account on the Profiles tab, or this row on the lane. It keeps its place in the chain; the lane just steps over it.',
    signedOut:
      'This account\u2019s credentials have expired. Sign it back in from the Profiles tab and the lane picks it up again.',
    runFailed:
      'The CLI was asked and exited without answering. The lane stepped over it rather than spending the work on a run that cannot come back.',
    capability: 'This model cannot do the piece of work in hand (reading an image, for one).',
    missing:
      'This step names an account that is no longer in use. Pick one for it on the lane, or remove the row.',
  };

  /** Keep a task summary readable inside a button without hiding which task it names. */
  function clamp(text: string, max = 80): string {
    return text.length <= max ? text : `${text.slice(0, max - 1).trimEnd()}…`;
  }

  /**
   * The paused board's ONE primary action, labelled with what it will actually do next rather than
   * with the name of a switch. Opening the board starts nothing, so this button is the only thing
   * that hands work to a worker and it has to say which work that is.
   */
  const continueAction = computed(() => {
    const next = props.lane.nextUp;
    const messages = next?.messages ?? 0;
    const waiting = messages === 1 ? '1 waiting message' : `${messages} waiting messages`;
    if (next?.taskSummary) {
      // A RESUME is worth saying out loud. The task is already `in_progress` and the board shows
      // it as held by nobody; without the word, pressing this looked like it would start something
      // else and leave that row stranded, when in fact this is exactly what picks it back up.
      return {
        label: next.resuming
          ? `Resume “${clamp(next.taskSummary)}”`
          : `Continue work on “${clamp(next.taskSummary)}”`,
        title:
          `Start every lane. The task lane ${next.resuming ? 'RESUMES' : 'picks up'} ` +
          `${next.taskId ?? 'the next servable task'} — “${next.taskSummary}” — ` +
          (next.resuming
            ? 'which the tracker still has in progress from an earlier worker; the new worker reads its work log and continues from there rather than restarting. '
            : '') +
          'The triage lane takes any unprocessed message, and the validate lane checks each task ' +
          'as it is finished. One worker at a time per lane.',
      };
    }
    if (messages > 0) {
      return {
        label: `Continue work — triage ${waiting}`,
        title:
          `Start every lane. No task is servable right now, so the triage lane goes first on the ${waiting}; ` +
          'the task lane starts the moment triage files something servable.',
      };
    }
    return {
      label: 'Start watching for work',
      title:
        'Start every lane. Nothing is servable and no message is waiting, so no worker spawns yet — ' +
        'the lanes attach and the first task or message to arrive is picked up on its own.',
    };
  });

  /** The one-line answer to "is anything happening?", painted above every detail. */
  const status = computed(() => {
    // Before the first snapshot every field below is the honest default, not a reading — and
    // "Paused — nothing is running" over a lane nobody has looked at is a claim, not an answer.
    if (!boardReady.value)
      return { tone: 'paused' as const, text: 'Reading this folder…', title: NOT_READ_TITLE };
    // OFFLINE OUTRANKS "WORKING": a worker alive now is a retry that will die on the same network
    // error, and each such run is not an attempt and not judged (`network-down.ts`).
    if (props.lane.offline !== undefined && !props.lane.paused)
      return {
        tone: 'paused' as const,
        text: 'Offline — waiting for the network, lanes resume by themselves',
        title:
          'The last worker run could not reach the model API. Nothing is judged or written on the task; each lane retries shortly and carries on from the work log as soon as a run gets through.',
      };
    if (tally.value.total > 0)
      return {
        tone: 'working' as const,
        text: workersRunningText(tally.value),
        title:
          tally.value.foreign > 0
            ? 'Worker subprocesses are alive against this tracker right now. The lanes below hold this window’s; the rest were left running by another window of this extension, which is what the “Stop other sessions” button at the bottom of this panel ends.'
            : 'A worker subprocess is alive and doing work right now. The lanes below say which lane holds it.',
      };
    if (props.lane.finishing)
      return {
        tone: 'paused' as const,
        // Not "Stopping": the Stop button ends workers, and nothing here is being ended.
        text: 'Paused — the worker already running is finishing first',
        title:
          'Pause never kills a worker mid-edit: it stops the NEXT one. The one already running is left to return on its own.',
      };
    if (props.lane.paused)
      return {
        tone: 'paused' as const,
        text: 'Paused — nothing is running',
        title:
          'No worker is running and none will start on its own. Work begins when you press the button below.',
      };
    return {
      tone: 'idle' as const,
      text: 'Watching for work — nothing to pick up yet',
      title:
        'Every lane is attached and will pick work up by itself as soon as a task or a message arrives.',
    };
  });

  /** One row per lane, carrying what the lane is for, what it is doing, and who is doing it. */
  /** The one split of the running workers into rows — see `laneAgents`. */
  const painted = computed(() => laneAgents(props.agents));
  const parallel = computed(() => props.lane.parallel);
  /**
   * THE TASK LANE'S SUB-LANES, ONE LIST (USER, 2026-11-14: "I expected the task lane to unite those
   * three"). The supervisor's own lanes plus live task workers it did not spawn (taken over after a
   * reload), padded with idle slots up to the lane count. Drawn inside the task lane's row.
   */
  const taskSlots = computed(() => {
    const p = parallel.value;
    if (!p?.on) return [];
    const busy: { taskId: string; summary?: string; startedAt?: string }[] = [...p.taskLanes];
    for (const a of props.agents) {
      if (a.role === 'task' && a.alive && a.taskId && !busy.some(l => l.taskId === a.taskId)) {
        busy.push({ taskId: a.taskId, ...(a.taskSummary && { summary: a.taskSummary }), ...(a.startedAt && { startedAt: a.startedAt }) });
      }
    }
    const n = Math.max(p.lanes ?? 0, busy.length);
    return Array.from({ length: n }, (_, i) => ({ slot: i + 1, ...busy[i] }));
  });
  const slotOf = (taskId: string | undefined) =>
    taskId === undefined ? undefined : taskSlots.value.find(s => s.taskId === taskId)?.slot;

  const lanes = computed(() =>
    LANE_COPY.map(copy => {
      const role = copy.role;
      const phase = props.lane[role] ?? LanePhase.idle;
      // The supervisor's own sentence, only while this lane is the one that is held.
      // The lane's own sentence, whenever it is not working — held, under supervision, or idle
      // with a backlog it cannot serve. An idle lane over four open tasks says which four and why
      // none of them is servable (reported 2026-09-21), instead of "watching for work".
      const reason = props.lane.laneReason?.[role];
      // PAINTED SHORT, KEPT WHOLE. The supervisor's sentence carries the task's own words and its
      // last log entry, and on a task that IS a written decision that is still a paragraph — red
      // text the width of the panel, which reads as a crash instead of as a lane waiting. The row
      // shows the head of it; `phaseTitle` below carries the whole thing on hover, and the task's
      // own page has the rest.
      const shortReason = reason === undefined ? undefined : clamp(reason, 150);
      // A quiet worker being judged. NOT a phase of its own: the lane is still working, and what
      // has changed is that somebody is now looking at HOW. See `LaneSupervision`.
      const supervision = props.lane.supervised?.[role];
      // HOW LONG THIS LANE'S RUN HAS BEEN GOING, read here so the head line can print it.
      // USER RULING, 2026-09-22: "time that runs … could be on right in the same line as Lane
      // task, Lane triage". On the worker row the counter sat after `doing` and `brief` — two
      // truncating sentences — so the one number a reader scans for slid left and right with
      // whatever the worker last logged. Each lane runs ONE worker at a time (the three
      // supervisors in `extension/index.ts` each spawn one and wait), so the lane's live run is
      // the lane's clock and belongs on the lane's own line.
      const live = painted.value.byRole[copy.role].find(a => a.alive && a.startedAt);
      const elapsed = live ? runningFor(live.startedAt, now.value) : '';
      // AND WHEN NOTHING RUNS, THE SAME SLOT SAYS HOW LONG AGO THE LAST RUN ENDED. User ruling,
      // 2026-09-25: "Done {{n}}s ago must be located in the same spot as ticking time on task
      // lane … upper right corner". On the worker row it sat after the row's truncating strings
      // and moved with them; a lane with several returned workers reads its newest one here.
      const last = live
        ? undefined
        : painted.value.byRole[copy.role]
            .filter(a => !a.alive && a.endedAt)
            .sort((x, y) => Date.parse(y.endedAt ?? '') - Date.parse(x.endedAt ?? ''))[0];
      const ago = last ? endedFor(last, now.value) : '';
      // THE LANE'S CHAIN, WALKED — user ruling, 2026-09-25: "each lane should show personal
      // fallback chain (up to active model), showing in colors disabled, timeout (with time) and
      // active." The host walks it (`chainTrace`); this only dresses each step, and the countdown
      // on a capped step ticks here off the same `now` as every other clock on the panel.
      // Switched-off steps are hidden: the user turned them off (user ask, 2026-11-16).
      const chain = (props.lane.chains?.[role] ?? []).filter(step => step.state !== 'switchedOff').map(step => ({
        ...step,
        pair: `${step.profile} (${shortModel(step.model)})`,
        note: STEP_NOTE[step.state],
        title:
          `${step.profile} (${step.model}). ` +
          (step.state === 'cap' && step.until !== undefined
            ? `Back ${countdown(step.until)}. `
            : '') +
          STEP_TITLE[step.state],
      }));
      return {
        ...copy,
        phase,
        running:
          live && elapsed
            ? {
                text: elapsed,
                title: `This worker started at ${live.startedAt} and has been running that long. The counter ticks every second. Workers are given a long ceiling — a real task takes tens of minutes.`,
              }
            : undefined,
        done: last && ago ? { text: ago, title: endedTitle(last) } : undefined,
        reason: shortReason,
        supervision,
        // What this lane would pick up next, counted on its head line — an idle pill over a
        // backlog otherwise reads as "nothing to do" when the opposite is true.
        queue: laneQueue(role, props.counts, props.lane.validatePending, painted.value.byRole.triage.filter(a => a.alive).length),
        chain,
        phaseTitle:
          phase === LanePhase.held
            ? heldTitle(reason)
            : phase === LanePhase.supervised && role === 'triage'
              ? 'A message came back unprocessed more than once, so the lane waits before serving it again. The line below says which message and when — it is not lost.'
              : PHASE_TITLE[phase],
        // `held` is the only yellow one: a lane under supervision or waiting on work is not blocked.
        reasonTone: phase === LanePhase.held ? 'fault' : 'plain',
        agents: painted.value.byRole[copy.role],
      };
    }),
  );

  /**
   * ACCOUNTS OUT OF BUDGET, as one block above the lanes rather than as a red sentence repeated on
   * every lane row that shares the account.
   *
   * WHY IT IS ITS OWN BLOCK: one account usually carries all three lanes, so a cap is one fact
   * about one account and three lanes stopped by it — printed per row it read as three
   * independent faults. And it is the one "not working" state on this board with an END TIME, so
   * it gets the thing none of the others can have: a countdown that moves, and a sentence saying
   * the lanes come back by themselves.
   */
  /** One warning per capped model, so the list reads account, model, reason, return — and an
   *  account-wide cap (no models named) is one item that says so. */
  const limits = computed(() =>
    (props.lane.limits ?? []).map(limit => {
      const title =
        `${limit.profile} answered “${limit.raw}”. The harness stops spawning on that account ` +
        `and picks it back up by itself at the reset — nothing is counted against any task and ` +
        `nobody is asked anything.`;
      const models = (limit.models ?? []).length
        ? limit.models
        : [{ model: '', until: limit.until }];
      // ONLY THE LANES HELD UP ARE NAMED: a lane that has this account lower in its chain has
      // already stepped to its stand-in, which its chain below says.
      const held = limit.stopped ?? [];
      return {
        profile: limit.profile,
        title,
        items: models.map(m => ({
          id: m.model,
          model: m.model ? shortModel(m.model) : 'every model',
          modelTitle: m.model || 'The cap holds every model on this account.',
          clock: countdown(m.until),
          at: clockAt(m.until),
          gone: m.gone,
        })),
        waits:
          held.length && !limit.fallbackTo
            ? `the ${new Intl.ListFormat('en').format(held)} ${held.length === 1 ? 'lane waits' : 'lanes wait'} — ${limit.fallbackBlocked ?? 'no fallback configured; add one in the Profiles tab to keep working through a cap'}`
            : undefined,
      };
    }),
  );

  /** How many warnings the list holds, for its heading. */
  const limitCount = computed(() => limits.value.reduce((n, l) => n + l.items.length, 0));

  /** Workers in a role no lane row shows, so none is ever silently dropped. Empty today — every
   *  role has a lane row — and kept because a new role must not vanish from the board. */
  const otherAgents = computed(() => painted.value.other);

  /**
   * TASKS THE TRACKER CALLS `in_progress` THAT NO LANE HERE IS HOLDING.
   *
   * The reported confusion, exactly: the tracker showed one task running, the lanes showed two
   * other task ids, and nothing on screen reconciled them. The tracker is shared — a Claude Code or
   * OpenCode session with the plugin claims tasks in the same database, and a claim from a killed
   * worker is never released by itself (there is no in_progress reaper) — so "in progress" and
   * "a lane here is on it" are two different facts and the board now prints both.
   *
   * Nothing is written from here. Whose claim it is cannot be known from this side, so the row says
   * what IS known: it is running according to the tracker, and not by us.
   */
  /**
   * THE TASK THE CONTINUE BUTTON WILL RESUME IS NOT LISTED HERE, and that is the point.
   *
   * Every in-progress task used to appear below as an unexplained claim, including the one the
   * task lane serves FIRST the moment work starts (`pickServable` resumes before it selects). That
   * row was pure noise: it named work that was about to become this board's own, while implying
   * something elsewhere was holding it. What is left after the filter is the genuinely stuck case
   * — in progress, and NOT what pressing the button picks up.
   */
  /**
   * The ids the Tasks tab can actually show — `snapshot.tasks`, the list it paints. A worker row
   * links its task only if the id is in here; see `offBoardTaskTitle` for the report behind it.
   */
  const onBoard = computed(() => new Set(props.tasks.map(t => t.id)));

  /** The tasks triage has filed from this message so far, as the Tasks tab holds them. */
  function filedFrom(m: { id: string }): BoardTask[] {
    const id = m.id.replace(/^message:⟨?|⟩$/g, '');
    return props.tasks.filter(t => t.messages?.some(x => x.id === id));
  }

  /**
   * A FINISHED VALIDATE ROW KEEPS ITS TASK ID, AND THE TASK LANE CAN BE ON THAT SAME TASK. User
   * message n20urwsgakdp331ov0ok, 2026-10-03: "How come task lane and validator lane work on the
   * same?". The two never hold one task at once — the validate lane only takes a `validating` row
   * and is stopped the moment it leaves, the task lane never takes one. So the overlap is always a
   * validator that has ended and handed the task back (rejected it, or ruled a handoff), and the
   * task lane reworking it. The row says so.
   */
  const reworking = computed(
    () => new Set(props.agents.filter(a => a.alive && a.role === 'task' && a.taskId).map(a => a.taskId)),
  );
  function sentBack(a: BoardAgent): boolean {
    return a.role === 'validate' && !a.alive && !!a.taskId && reworking.value.has(a.taskId);
  }

  const unattended = computed(() => {
    const held = new Set(props.agents.filter(a => a.alive && a.taskId).map(a => a.taskId));
    const resuming = props.lane.nextUp?.resuming ? props.lane.nextUp.taskId : null;
    return props.tasks.filter(
      t => t.state === 'in_progress' && !held.has(t.id) && t.id !== resuming,
    );
  });

  /** Says which of the two jobs the press will actually do, because they are not the same act:
   *  ending a process, or handing back a claim no process is behind. */
  const otherLabel = computed(() =>
    foreignWorkers.value > 0
      ? `Stop ${foreignWorkers.value} other session${foreignWorkers.value === 1 ? '' : 's'}`
      : `Hand ${unattended.value.length === 1 ? 'it' : 'them'} back to this board`,
  );

  /**
   * What "under supervision" means, in one place. Written to answer the question it raises — "is my
   * work about to be killed?" — because the honest answer is usually no.
   */
  const SUPERVISION_TITLE =
    'This lane’s worker has gone quiet — no tracker call and no output — so the supervisor is looking at what it is actually doing: the processes running under it, the pages it has called, its own last words. Nothing is stopped on a clock any more; a worker in the middle of a build or a test run is left alone. If it is stopped, the task is frozen with a question for you rather than handed straight back to the pool, so nothing retries the same wall.';

  /** One sentence for both the row badge and the button: what is known, and what is not. */
  const UNATTENDED_TITLE =
    'The tracker has this task in progress, no lane in this window is on it, and starting work here will NOT pick it up either — the lane resumes at most one in-progress task and this is not the one. That leaves another session working it (a Claude Code / OpenCode plugin run, or another window of this panel) or a claim a stopped worker left behind; nothing on this side can tell which. Handing it back puts it in this board’s pool and writes that on the task, so whoever takes it continues rather than restarts.';
</script>

<template>
  <section
    :class="ui.panel()"
    aria-label="Right now — what the workers are doing and the control that starts or stops them"
  >
    <div :class="ui.head()">
      <h2
        :class="ui.title()"
        title="Whether any worker is running, which lane holds it, and the one control that starts or stops automatic work."
      >
        Right now
      </h2>
      <span
        :class="ui.status({ tone: status.tone })"
        :title="status.title"
        >{{ status.text }}</span
      >
    </div>

    <div :class="ui.actions()">
      <!-- WHICH BUTTON IS SHOWN AND WHAT IT SAYS WHILE BUSY ARE ABOUT DIFFERENT MOMENTS, and that
           is why the two busy labels look swapped. `setPaused` is optimistic (`optimistic.ts`), and
           its op lives exactly as long as the control is busy (`sendIntent` drops it on either
           outcome) — so the instant Start is pressed, `lane.paused` is already false and the OTHER
           button is the one rendering. Its busy text therefore has to name the act still in flight,
           which is the one that flipped the flag to what it now is. Reported 2026-09-21: pressing
           Start showed "Pausing…".

           Nothing may be started before the first snapshot: the lane shown is `EMPTY_BOARD`'s
           stopped default, not a lane anyone has read, and the root it would run in is not known
           yet either. -->
      <button
        v-if="props.lane.paused"
        type="button"
        :disabled="!boardReady || pausedBusy"
        :aria-busy="pausedBusy"
        :class="ui.button({ intent: 'resume' })"
        :title="!boardReady ? NOT_READ_TITLE : pausedBusy ? BUSY_TITLE : continueAction.title"
        :aria-label="pausedBusy ? 'Pausing the lanes — waiting for the host' : continueAction.label"
        @click="$emit('setPaused', false)"
      >
        {{ pausedBusy ? 'Pausing…' : continueAction.label }}
      </button>
      <button
        v-else
        type="button"
        :disabled="!boardReady || pausedBusy"
        :aria-busy="pausedBusy"
        :class="ui.button({ intent: 'primary' })"
        :title="!boardReady ? NOT_READ_TITLE : pausedBusy ? BUSY_TITLE : pauseTitle"
        :aria-label="pausedBusy ? 'Starting work — waiting for the host' : pauseLabel"
        @click="$emit('setPaused', true)"
      >
        {{ pausedBusy ? 'Starting…' : pauseLabel }}
      </button>
      <!-- The other half of the pair, and a different act: pause stops the NEXT worker, this ends
           the ones running now. The two labels are written to be read TOGETHER — "let it finish"
           beside "stop it now" — because that is the only question a reader has at this moment.
           Shown only when there is something to stop, disabled until they are actually gone: the
           signal is a request, and the button must not claim more than that. -->
      <button
        v-if="stopTarget > 0 || props.lane.stopping"
        type="button"
        :disabled="props.lane.stopping || !boardReady || stopBusy"
        :aria-busy="stopBusy"
        :class="ui.button({ intent: 'stop' })"
        :title="stopBusy ? BUSY_TITLE : stopTitle"
        :aria-label="stopBusy ? 'Stopping the workers — waiting for the board' : stopLabel"
        @click="$emit('stopWorkers')"
      >
        {{ stopBusy ? 'Stopping…' : stopLabel }}
      </button>
    </div>

    <!-- ANOTHER FOLDER'S WORKERS. Offered as the folder they run in: this folder's Stop does not
         reach them, and opening theirs is where they can be watched or stopped. -->
    <div
      v-for="group in elsewhere"
      :key="group.dir"
      :class="ui.actions()"
    >
      <span :class="ui.hint()">{{ group.text }}</span>
      <button
        type="button"
        :disabled="switching"
        :aria-busy="switching"
        :class="ui.button({ intent: 'secondary' })"
        :title="switching ? BUSY_TITLE : group.title"
        :aria-label="switching ? 'Switching folder — waiting for the host' : group.label"
        @click="$emit('openRoot', group.dir)"
      >
        {{ group.label }}
      </button>
    </div>

    <div
      v-if="props.lane.finishing"
      :class="ui.finishing()"
    >
      Paused. No new worker will start — the one already running is finishing first.
    </div>
    <div
      v-else-if="props.lane.paused"
      :class="ui.hint()"
    >
      Nothing is running. Work resumes when you press the button above. The pause stays on across
      window reloads until you press it.
    </div>
    <div
      v-else
      :class="ui.hint()"
    >
      All three lanes run by themselves — one triage worker per unprocessed message, one task worker
      per ready task, one validate worker per finished task — one at a time WITHIN a lane, but the
      lanes run beside each other: a task can be validated while the next one is worked.
    </div>

    <!-- ACCOUNTS ON HOLD. Above the lanes, because it explains them: three lanes that "cannot
         start" over one account out of budget is one fact, and the reader needs the clock before
         the symptom. -->
    <div
      v-if="limits.length"
      :class="ui.limits()"
    >
      <div :class="ui.limitHead()">
        {{
          limitCount === 1
            ? 'Out of budget — the lanes come back by themselves'
            : `${limitCount} out of budget — the lanes come back by themselves`
        }}
      </div>
      <ul :class="ui.limitList()">
        <template
          v-for="limit in limits"
          :key="limit.profile"
        >
          <li
            v-for="item in limit.items"
            :key="`${limit.profile}:${item.model}`"
            :class="ui.limitRow()"
            :title="limit.title"
          >
            <span class="font-mono text-zinc-300">{{ limit.profile }}</span>
            ·
            <span
              class="font-mono text-zinc-300"
              :title="item.modelTitle"
              >{{ item.model }}</span
            >
            <!-- The header already says "out of budget"; the row carries only the clock, on its own
                 line so the return times line up and scan down the list. -->
            <!-- A model the CLI no longer has comes back on no clock: say why instead of counting down. -->
            <span
              v-if="item.gone"
              :class="ui.limitWhen()"
              :title="item.gone"
            >
              no longer offered by its CLI — used again once model discovery lists it
            </span>
            <span
              v-else
              :class="ui.limitWhen()"
            >
              back
              <span :class="ui.limitClock()">{{ item.clock }}</span>
              ({{ item.at }})
            </span>
            <RetryModelButton
              :profile="limit.profile"
              :model="item.id"
              @retry="$emit('retryModel', { profile: limit.profile, model: item.id })"
            />
          </li>
          <!-- The one case the lane chains cannot say: a lane stopped with nowhere to step to. -->
          <li
            v-if="limit.waits"
            :class="ui.limitBlocked()"
          >
            {{ limit.waits }}
          </li>
        </template>
      </ul>
    </div>

    <div :class="ui.lanes()">
      <template
        v-for="l in lanes"
        :key="l.role"
      >
        <div
          :class="ui.lane()"
        >
          <div :class="ui.laneHead()">
            <span
              :class="ui.laneLabel()"
              :title="l.title"
              >{{ l.label }}</span
            >
            <span
              :class="ui.pill({ tone: l.phase })"
              :title="l.phaseTitle"
              >{{ PHASE_LABEL[l.phase] }}</span
            >
            <span
              :class="ui.laneQueue({ empty: !l.queue.count })"
              :title="l.queue.title"
              >{{ l.queue.text }}</span
            >
            <!-- THE TIME THAT RUNS, at the end of the lane's own line — the same place on every
                 lane. It used to ride the worker row, where it moved with the length of the
                 worker's last log line. -->
            <span
              v-if="l.running"
              :class="ui.laneElapsed()"
              :title="l.running.title"
              >{{ l.running.text }}</span
            >
            <span
              v-else-if="l.done"
              :class="ui.laneElapsed()"
              :title="l.done.title"
              >done {{ l.done.text }} ago</span
            >
          </div>
          <div :class="ui.does()">{{ l.does }}</div>
          <!-- WHO THIS LANE ASKED, IN ORDER, ending at the step it runs. The rows above the last one
               are steps that were tried and stepped over; what sits below the running step was never
               consulted and is not painted. -->
          <ol
            v-if="l.chain.length"
            :class="ui.chain()"
            :aria-label="`${l.label} fallback order`"
          >
            <li
              v-for="(step, i) in l.chain"
              :key="`${step.profile}:${step.model}:${i}`"
              :class="ui.chainItem()"
            >
              <span
                v-if="i"
                :class="ui.chainArrow()"
                aria-hidden="true"
                >→</span
              >
              <span
                :class="ui.chainStep({ step: step.state })"
                :title="step.title"
              >
                <span :class="ui.chainPair()">{{ step.pair }}</span>
                <span v-if="step.note">· {{ step.note }}</span>
              </span>
            </li>
          </ol>
          <div
            v-if="l.supervision"
            :class="ui.supervision()"
            :title="SUPERVISION_TITLE"
          >
            <span
              :class="ui.pill({ tone: 'supervised' })"
              :title="SUPERVISION_TITLE"
              >{{
                l.supervision.judging ? 'under supervision — reading the run' : 'under supervision'
              }}</span
            >
            <span class="ml-2">
              <template v-if="!l.supervision.ended"
                >quiet {{ Math.round(l.supervision.quietMs / 60000) }}m — </template
              >{{ l.supervision.note }}</span
            >
          </div>
          <div
            v-if="l.reason"
            :class="l.reasonTone === 'fault' ? ui.reason() : ui.calmReason()"
            :title="l.phaseTitle"
          >
            {{ l.reason }}
          </div>
          <!-- LOOK NOW. A lane that keeps getting nowhere waits longer between tries (the backoff
               that replaced the attempt cap on 2026-09-20), and until this button existed the only
               ways to cut that wait short were the palette command, a settings change,
               pause-then-resume, or a window reload — none of them on the board, and the first
               three invisible from it. It is rendered whenever the lane is held AND spawning
               is on: while paused the primary Continue button above already retries every lane, so a
               second control for the same act would be the noise. -->
          <button
            v-if="l.phase === LanePhase.held && !props.lane.paused"
            type="button"
            :class="ui.button({ intent: 'secondary' })"
            :disabled="!boardReady || isBusy(controlKey('lookAgain', l.role))"
            :aria-busy="isBusy(controlKey('lookAgain', l.role))"
            :title="
              !boardReady
                ? NOT_READ_TITLE
                : isBusy(controlKey('lookAgain', l.role))
                  ? BUSY_TITLE
                  : LOOK_AGAIN_TITLE
            "
            :aria-label="`Make the ${l.label.toLowerCase()} look for work again`"
            @click="$emit('lookAgain', l.role)"
          >
            {{ isBusy(controlKey('lookAgain', l.role)) ? 'Looking again…' : 'Look again' }}
          </button>
          <div
            v-if="l.role === 'task' && (parallel?.on || parallel?.impossible || parallel?.lanesWhy)"
            data-parallel-mode
            :class="ui.does()"
          >
            <template v-if="parallel.on">Parallel on: {{ taskSlots.filter(t => t.taskId).length }} of {{ taskSlots.length }} task lanes busy.</template>
            <template v-else-if="parallel.impossible">Parallel off — it cannot work here: {{ parallel.impossible }}</template>
            <template v-else>
              <span data-lanes-why>One task lane — {{ parallel.lanesWhy }}.</span>
            </template>
            <label v-if="parallel.wanted !== undefined">
              Task lanes
              <input
                type="number"
                min="1"
                step="1"
                data-lane-count
                :value="parallel.wanted"
                :disabled="!boardReady || lanesBusy"
                :aria-busy="lanesBusy"
                :title="!boardReady ? NOT_READ_TITLE : lanesBusy ? BUSY_TITLE : 'How many task workers may run at once'"
                @change="onLaneCount"
              />
            </label>
          </div>
          <!-- SUB-LANES INSIDE THE TASK LANE (USER, 2026-11-14): one card per lane slot, in slot order
               (CSS order, so the worker rows keep their own markup), idle slots dimmed. -->
          <div :class="l.role === 'task' && parallel?.on ? ui.subLanes() : 'contents'">
          <div
            v-for="t in l.role === 'task' ? taskSlots.filter(t => !t.taskId || !l.agents.some(a => a.taskId === t.taskId)) : []"
            :key="`slot-${t.slot}`"
            :data-task-lane="t.taskId ?? 'idle'"
            :class="[ui.worker(), ui.subLane(), t.taskId ? '' : 'opacity-70']"
            :style="{ order: t.slot }"
          >
            <span :class="ui.workerName()">Lane {{ t.slot }}</span>
            <span :class="ui.does()">{{ t.taskId ? `${t.taskId}${t.summary ? ` · ${t.summary}` : ''}` : 'idle' }}</span>
            <span v-if="t.taskId && t.startedAt" data-lane-elapsed :title="`This lane started its task at ${t.startedAt}.`">{{ runningFor(t.startedAt, now) }}</span>
          </div>
          <div
            v-for="a in l.agents"
            :key="a.name"
            :data-task-lane="l.role === 'task' && slotOf(a.taskId) ? a.taskId : undefined"
            :class="[ui.worker(), l.role === 'task' && parallel?.on ? ui.subLane() : '']"
            :style="l.role === 'task' && slotOf(a.taskId) ? { order: slotOf(a.taskId) } : undefined"
          >
            <span
              v-if="l.role === 'task' && slotOf(a.taskId)"
              :class="ui.workerName()"
              >Lane {{ slotOf(a.taskId) }}</span
            >
            <span
              v-if="l.role === 'task' && slotOf(a.taskId) && a.alive && a.startedAt"
              data-lane-elapsed
              :title="`This worker started at ${a.startedAt}.`"
              >{{ runningFor(a.startedAt, now) }}</span
            >
            <span
              :class="ui.dot({ alive: a.alive, supervised: !!l.supervision })"
              :title="workerAliveTitle(a.alive, !!l.supervision)"
              :aria-label="workerAliveTitle(a.alive, !!l.supervision)"
            ></span>
            <span
              :class="ui.workerName()"
              :title="ROLE_TITLE[a.role]"
              >{{ a.name }}</span
            >
            <span
              v-if="!a.taskId"
              :class="ui.brief()"
              :title="`This worker was briefed with: ${a.briefed ?? '(nothing yet)'}. It is not on a single task — a triage worker works one waiting message.`"
              >{{ a.briefed ?? 'nothing yet' }}</span
            >
            <!-- WHICH MESSAGE A TRIAGE WORKER IS ON. User report, 2026-09-25: the row said what page
                 the worker was on and never which message it was triaging. Only while it runs: a
                 finished worker kept quoting its message, so an idle lane read as busy (2026-10-03). -->
            <span
              v-if="a.alive && a.message"
              :class="ui.message()"
              :title="messageTitle(a.message)"
              >{{ messageLine(a.message) }}</span
            >
            <!-- AND WHAT CAME OF IT: each task filed from the message, with its status. -->
            <button
              v-for="t in a.alive && a.message ? filedFrom(a.message) : []"
              :key="t.id"
              type="button"
              :class="ui.filedTask()"
              :title="taskLinkTitle(t.id, t.summary ?? t.ask)"
              :aria-label="`Open the task filed from this message: ${t.summary ?? t.ask}`"
              @click="openTask(t.id)"
            >
              filed: {{ t.summary ?? t.ask }} · {{ stateLabel(t.stateRaw ?? t.state) }}
            </button>
            <!-- THE WORKER'S OWN LAST MOVE. Everything else on this row is the host describing a
                 process it spawned; this is the page the worker itself asked the tracker for. -->
            <span
              v-if="a.taskId && a.briefed"
              :class="ui.doing()"
              :title="`What this worker last did through the tracker${a.lastStep ? ` (the ${a.lastStep} page` + (a.lastStepAt ? `, at ${a.lastStepAt}` : '') + ')' : ''}. It comes from the worker's own guide calls, not from watching the process.`"
              >{{ a.briefed }}</span
            >
            <!-- Neither counter is here any more — the live one and "done … ago" both sit on the
                 lane head above, at the one place they can be read without hunting for them. -->
            <!-- Busy and stopped-being-anything look identical from the process table; they do not
                 look identical here. -->
            <span
              v-if="sentBack(a)"
              :class="ui.sentBack()"
              title="This validation run has ended. It did not pass the task: it sent it back to a worker, and the task lane is working that same task again now. The two lanes are not on it at once."
              >sent back — task lane reworking it</span
            >
            <span
              v-if="quietFor(a, now)"
              :class="ui.quiet()"
              :title="quietTitle(a)"
              >quiet {{ quietFor(a, now) }}</span
            >
            <!-- WHAT IT IS ON, and a way in. The row used to print the brief line and stop there, so
                 the one thing a reader wants next — the task itself — was a hunt through the Tasks
                 tab by eye. It is a LINK only when the Tasks tab holds that task: following one to a
                 list that does not contain it is the bug this branch exists for. Its id comes first on
                 every lane (user report, 2026-10-02), then the summary when the snapshot holds one. -->
            <button
              v-if="a.taskId && onBoard.has(a.taskId)"
              type="button"
              :class="ui.taskLink()"
              :title="taskLinkTitle(a.taskId, a.taskSummary)"
              :aria-label="`Open the task this worker is on: ${a.taskSummary ?? a.taskId}`"
              @click="openTask(a.taskId)"
            >
              <IdChip
                kind="task"
                :id="a.taskId"
              />{{ a.taskSummary ? ` · ${a.taskSummary}` : '' }}
            </button>
            <span
              v-else-if="a.taskId"
              :class="ui.offBoardTask()"
              :title="offBoardTaskTitle(a.taskId)"
              ><IdChip
                kind="task"
                :id="a.taskId"
              />{{ a.taskSummary ? ` · ${a.taskSummary}` : '' }}</span
            >
          </div>
          </div>
          <div
            v-if="l.agents.length === 0 && l.phase !== LanePhase.working"
            :class="ui.hint()"
            :title="`No worker process is alive in the ${l.label.toLowerCase()} — nothing is being spent on it right now.`"
          >
            no worker running in this lane
          </div>
        </div>
      <!-- THE WEAVE LANE, after the validate lane: a sub-lane's change is checked in its own space,
           and only a passing one is landed in the real tree (task -> validate -> weave). -->
      <div
        v-if="l.role === 'validate' && parallel?.on"
        :class="ui.lanes()"
      >
        <template v-if="parallel.on">
          <div
            data-weave-lane
            :class="ui.lane()"
          >
            <div :class="ui.laneHead()">
              <span
                :class="ui.laneLabel()"
                title="Lands each finished change into the project one at a time; resolves and reviews a conflicting one first."
                >Weave lane</span
              >
            </div>
            <div
              data-weave="current"
              :class="ui.does()"
            >
              <template v-if="parallel.weave.current"
                >{{ parallel.weave.current.kind === 'resolution' ? 'Resolving conflict of' : 'Landing' }}
                {{ parallel.weave.current.taskId }}</template
              >
              <template v-else>Nothing landing now</template>
            </div>
            <div
              data-weave="queue"
              :class="ui.does()"
            >
              Waiting to land:
              {{ parallel.weave.queue.length ? parallel.weave.queue.join(', ') : 'queue empty' }}
            </div>
            <div
              v-if="parallel.weave.held.length"
              data-weave="held"
              :class="ui.does()"
            >
              Held on your answer: {{ parallel.weave.held.join(', ') }}
            </div>
            <div
              v-if="parallel.weave.question"
              data-weave="question"
              :class="ui.does()"
            >
              Question: {{ parallel.weave.question.ask }} ({{ parallel.weave.question.tasks.join(', ') }})
            </div>
          </div>
        </template>
      </div>
      </template>
    </div>

    <div
      v-for="a in otherAgents"
      :key="a.name"
      :class="ui.worker()"
      :title="ROLE_TITLE[a.role] ?? 'A worker running in a role this board has no lane row for.'"
    >
      <span
        :class="ui.dot({ alive: a.alive })"
        :title="workerAliveTitle(a.alive)"
        :aria-label="workerAliveTitle(a.alive)"
      ></span>
      <span :class="ui.workerName()">{{ a.name }}</span>
      <span :class="ui.brief()">{{ a.role }} · briefed on {{ a.briefed ?? 'nothing yet' }}</span>
    </div>

    <!-- The tracker says these are running; no lane here is on them. Both facts, on one line, so
         a claim held by another session (or left behind by a killed worker) is never read as this
         harness's current work. -->
    <div
      v-if="unattended.length"
      :class="ui.unattended()"
    >
      <div
        :class="ui.hint()"
        :title="UNATTENDED_TITLE"
      >
        in progress, but not in a lane here:
      </div>
      <div
        v-for="t in unattended"
        :key="t.id"
        :class="ui.worker()"
      >
        <span
          :class="ui.dot({ alive: false })"
          :title="workerAliveTitle(false)"
          :aria-label="workerAliveTitle(false)"
        ></span>
        <button
          type="button"
          :class="ui.taskLink()"
          :title="taskLinkTitle(t.id, t.summary ?? t.ask)"
          :aria-label="`Open task ${t.id}, which the tracker marks in progress with no lane here holding it`"
          @click="openTask(t.id)"
        >
          {{ t.summary ?? t.ask }}
        </button>
        <!-- NOT "other session": a worker stopped mid-task leaves this row behind with nothing
             running, and claiming a session exists sent the user looking for one. -->
        <span
          :class="ui.pill({ tone: 'idle' })"
          :title="UNATTENDED_TITLE"
          >not held here</span
        >
      </div>
      <!-- DIRECTLY UNDER THE ROWS IT ACTS ON. It sat in the action row at the top of the panel,
           four blocks away from the only thing that explains it, where "release" named no subject
           and no source. Here the rows above it are the subject. -->
      <button
        type="button"
        :disabled="othersBusy"
        :aria-busy="othersBusy"
        :class="ui.button({ intent: 'stop' })"
        :title="
          othersBusy
            ? BUSY_TITLE
            : foreignWorkers > 0
              ? 'Ends the workers another VS Code window left running against this tracker — each asked to stop (SIGTERM), never killed outright — and puts the tasks above back in this board’s pool. This window’s own workers are not touched: that is what Stop workers does.'
              : 'Puts the tasks above back in this board’s pool, so the task lane can pick them up. Nothing is killed: no worker of this window is on them. The hand-back is written on each task’s work log, so whoever takes it continues from what the last attempt finished.'
        "
        :aria-label="othersBusy ? 'Handing the tasks back — waiting for the board' : otherLabel"
        @click="$emit('stopOtherSessions')"
      >
        {{ othersBusy ? 'Handing back…' : otherLabel }}
      </button>
    </div>
  </section>
</template>
