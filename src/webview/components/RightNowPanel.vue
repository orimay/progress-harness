<script setup lang="ts">
  import { tv } from 'tailwind-variants';
  import { computed } from 'vue';
  import {
    type BoardAgent,
    type BoardTask,
    LanePhase,
    type LaneState,
  } from '../../shared/protocol.ts';
  import { now } from '../clock';
  import { openTask } from '../nav';
  import {
    heldTitle,
    LANE_COPY,
    ROLE_TITLE,
    quietFor,
    quietTitle,
    runningFor,
    taskLinkTitle,
    workerAliveTitle,
  } from '../useBoard';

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
  const props = defineProps<{ lane: LaneState; agents: BoardAgent[]; tasks: BoardTask[] }>();

  defineEmits<{ setPaused: [boolean]; stopWorkers: []; stopOtherSessions: [] }>();

  /** Workers this host can still see running — the thing "Stop workers" is aimed at. */
  const stopTarget = computed(() => props.lane.workersAlive ?? 0);

  /** Worker PROCESSES another window of this extension left running here. Only these can be
   *  signalled; a claim with no registry entry (a plugin session, or a worker that was stopped)
   *  can only have its task handed back. */
  const foreignWorkers = computed(() => props.lane.foreignWorkers ?? 0);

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
    stopTarget.value > 0
      ? `Pause — let ${stopTarget.value === 1 ? 'it' : `all ${stopTarget.value}`} finish`
      : 'Pause — start no new workers',
  );

  const pauseTitle = computed(() =>
    stopTarget.value > 0
      ? `Stop spawning new workers in every lane. The ${stopTarget.value === 1 ? 'worker' : `${stopTarget.value} workers`} running right now ${stopTarget.value === 1 ? 'is' : 'are'} left to finish — pause never interrupts work mid-edit. To end ${stopTarget.value === 1 ? 'it' : 'them'} now, use the Stop button beside this one.`
      : 'Stop spawning new workers in every lane. Nothing is running, so nothing is interrupted.',
  );

  const stopTitle = computed(() =>
    props.lane.stopping
      ? 'Asked every worker to stop (SIGTERM) and waiting for the processes to go. Nothing is killed harder than that: a worker cut off between an edit and the tracker page that records it would lose the work it just did.'
      : 'End the workers that are running right now, and pause the lanes so nothing replaces them. Each one is asked to stop — what it already recorded on its task stays, and the task goes back to the pool for the next worker.',
  );

  const uiFn = tv({
    slots: {
      panel: 'rounded-xl border border-zinc-800/70 bg-zinc-900/40 p-3 space-y-3',
      head: 'flex items-baseline gap-2 flex-wrap',
      title: 'text-xs font-semibold text-zinc-400 uppercase tracking-wide',
      status: 'text-[13px] font-medium',
      actions: 'flex gap-2 flex-wrap items-center',
      // NOT `shrink-0`, and NOT one line. The primary button's label carries a task summary, and a
      // long summary used to push the button past the panel edge — a nowrap pill wider than its
      // own container. It wraps inside the panel now and never grows past it.
      button:
        'rounded-lg text-xs font-medium px-3 py-1.5 min-w-0 max-w-full text-left whitespace-normal break-words',
      hint: 'text-[11px] text-zinc-500',
      finishing: 'text-[11px] text-amber-300',
      reason: 'text-[11px] text-rose-300',
      lanes: 'space-y-2',
      lane: 'rounded-lg border border-zinc-800/70 bg-zinc-950/40 px-3 py-2 space-y-1 min-w-0',
      laneHead: 'flex items-center gap-2 flex-wrap',
      laneLabel: 'text-[13px] font-medium text-zinc-200',
      does: 'text-[11px] text-zinc-500',
      pill: 'inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium border whitespace-nowrap',
      worker: 'flex items-center gap-2 min-w-0 text-[11px] text-zinc-400',
      dot: 'w-2 h-2 rounded-full shrink-0',
      workerName: 'font-mono text-zinc-300 shrink-0',
      brief: 'min-w-0 truncate',
      taskLink:
        'min-w-0 truncate text-left text-zinc-200 hover:text-sky-300 underline underline-offset-2 decoration-zinc-700',
      elapsed: 'shrink-0 text-zinc-600 tabular-nums',
      doing: 'min-w-0 truncate text-zinc-300',
      quiet: 'shrink-0 text-amber-300',
      unattended: 'space-y-1 border-t border-zinc-800/70 pt-2',
    },
    variants: {
      tone: {
        working: { pill: 'bg-sky-500/10 text-sky-300 border-sky-500/30', status: 'text-sky-300' },
        held: { pill: 'bg-rose-500/10 text-rose-300 border-rose-500/30', status: 'text-rose-300' },
        paused: {
          pill: 'bg-amber-500/10 text-amber-300 border-amber-500/30',
          status: 'text-amber-300',
        },
        idle: {
          pill: 'bg-zinc-500/10 text-zinc-400 border-zinc-500/30',
          status: 'text-zinc-300',
        },
      },
      intent: {
        resume: { button: 'bg-emerald-600 hover:bg-emerald-500' },
        primary: { button: 'bg-sky-600 hover:bg-sky-500' },
        secondary: { button: 'bg-zinc-700 hover:bg-zinc-600' },
        stop: {
          button:
            'bg-rose-700 hover:bg-rose-600 disabled:bg-zinc-800 disabled:text-zinc-500 disabled:cursor-progress',
        },
      },
      alive: {
        true: { dot: 'bg-emerald-400' },
        false: { dot: 'bg-zinc-600' },
      },
    },
    defaultVariants: { tone: 'idle', intent: 'secondary', alive: true },
  });

  const ui = uiFn();

  /** One sentence per phase, so a status word never has to be guessed at. `held` and `paused` are
   *  different situations and get different explanations: one needs a fix, the other is a switch. */
  const PHASE_TITLE: Record<LanePhase, string> = {
    idle: 'Attached and watching — this lane is running, there is just nothing for it to pick up right now.',
    working:
      'A worker is running in this lane right now. It finishes its task before the lane takes another.',
    held: heldTitle(),
    paused:
      'Automatic spawning is switched off for this lane — press the Continue work button above to start it.',
  };

  /** The phase word as it is PAINTED. `paused`/`idle` are this tool's words; these are the user's.
   *  `paused` is NOT painted "stopped": that is the word on the button beside it that ends running
   *  workers, and a paused lane has not ended anything — it just starts nothing new. */
  const PHASE_LABEL: Record<LanePhase, string> = {
    idle: 'watching for work',
    working: 'working',
    held: 'cannot start',
    paused: 'starting nothing new',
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
    const live = props.agents.filter(a => a.alive).length;
    if (live > 0)
      return {
        tone: 'working' as const,
        text: live === 1 ? '1 worker is running' : `${live} workers are running`,
        title:
          'A worker subprocess is alive and doing work right now. The lanes below say which lane holds it.',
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
  const lanes = computed(() =>
    LANE_COPY.map(copy => {
      const role = copy.role;
      const phase = props.lane[role] ?? LanePhase.idle;
      // The supervisor's own sentence, only while this lane is the one that is held.
      const reason = phase === LanePhase.held ? props.lane.heldReason?.[role] : undefined;
      // The validate lane is the one lane that can be IDLE with work behind it: its queue is the
      // task ids the task lane handed over. Said on the row, because an idle pill over a backlog
      // reads as "everything is checked" when the opposite is true.
      const queued = copy.role === 'validate' ? (props.lane.validatePending ?? 0) : 0;
      return {
        ...copy,
        phase,
        reason,
        queued:
          queued > 0
            ? queued === 1
              ? '1 finished task waiting to be checked'
              : `${queued} finished tasks waiting to be checked`
            : '',
        phaseTitle: phase === LanePhase.held ? heldTitle(reason) : PHASE_TITLE[phase],
        agents: props.agents.filter(a => a.role === copy.role),
      };
    }),
  );

  /** Workers in a role no lane row shows, so none is ever silently dropped. Empty today — every
   *  role has a lane row — and kept because a new role must not vanish from the board. */
  const otherAgents = computed(() =>
    props.agents.filter(a => !LANE_COPY.some(l => l.role === a.role)),
  );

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
      <button
        v-if="props.lane.paused"
        :class="ui.button({ intent: 'resume' })"
        :title="continueAction.title"
        :aria-label="continueAction.label"
        @click="$emit('setPaused', false)"
      >
        {{ continueAction.label }}
      </button>
      <button
        v-else
        :class="ui.button({ intent: 'primary' })"
        :title="pauseTitle"
        :aria-label="pauseLabel"
        @click="$emit('setPaused', true)"
      >
        {{ pauseLabel }}
      </button>
      <!-- The other half of the pair, and a different act: pause stops the NEXT worker, this ends
           the ones running now. The two labels are written to be read TOGETHER — "let it finish"
           beside "stop it now" — because that is the only question a reader has at this moment.
           Shown only when there is something to stop, disabled until they are actually gone: the
           signal is a request, and the button must not claim more than that. -->
      <button
        v-if="stopTarget > 0 || props.lane.stopping"
        type="button"
        :disabled="props.lane.stopping"
        :class="ui.button({ intent: 'stop' })"
        :title="stopTitle"
        :aria-label="stopLabel"
        @click="$emit('stopWorkers')"
      >
        {{ stopLabel }}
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
      Nothing is running. Opening this board never starts a worker — work begins when you press the
      button above, and only until this window closes. Every window opens stopped, so you press it
      again next time.
    </div>
    <div
      v-else
      :class="ui.hint()"
    >
      All three lanes run by themselves — one triage worker per unprocessed message, one task
      worker per ready task, one validate worker per finished task — one at a time WITHIN a lane,
      but the lanes run beside each other: a task can be validated while the next one is worked.
    </div>

    <div :class="ui.lanes()">
      <div
        v-for="l in lanes"
        :key="l.role"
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
        </div>
        <div :class="ui.does()">{{ l.does }}</div>
        <div
          v-if="l.queued"
          :class="ui.hint()"
          title="Handed over by the task lane and not checked yet. They are validated oldest first, one at a time, and the queue survives a window reload."
        >
          {{ l.queued }}
        </div>
        <div
          v-if="l.reason"
          :class="ui.reason()"
          :title="l.phaseTitle"
        >
          {{ l.reason }}
        </div>
        <div
          v-for="a in l.agents"
          :key="a.name"
          :class="ui.worker()"
        >
          <span
            :class="ui.dot({ alive: a.alive })"
            :title="workerAliveTitle(a.alive)"
            :aria-label="workerAliveTitle(a.alive)"
          ></span>
          <span
            :class="ui.workerName()"
            :title="ROLE_TITLE[a.role]"
            >{{ a.name }}</span
          >
          <!-- WHAT IT IS ON, and a way in. The row used to print the brief line and stop there, so
               the one thing a reader wants next — the task itself — was a hunt through the Tasks
               tab by eye. -->
          <button
            v-if="a.taskId"
            type="button"
            :class="ui.taskLink()"
            :title="taskLinkTitle(a.taskId, a.taskSummary)"
            :aria-label="`Open the task this worker is on: ${a.taskSummary ?? a.taskId}`"
            @click="openTask(a.taskId)"
          >
            {{ a.taskSummary ?? a.taskId }}
          </button>
          <span
            v-else
            :class="ui.brief()"
            :title="`This worker was briefed with: ${a.briefed ?? '(nothing yet)'}. It is not on a single task — a triage worker works one waiting message.`"
            >{{ a.briefed ?? 'nothing yet' }}</span
          >
          <!-- THE WORKER'S OWN LAST MOVE. Everything else on this row is the host describing a
               process it spawned; this is the page the worker itself asked the tracker for. -->
          <span
            v-if="a.taskId && a.briefed"
            :class="ui.doing()"
            :title="`What this worker last did through the tracker${a.lastStep ? ` (the ${a.lastStep} page` + (a.lastStepAt ? `, at ${a.lastStepAt}` : '') + ')' : ''}. It comes from the worker's own guide calls, not from watching the process.`"
            >{{ a.briefed }}</span
          >
          <span
            v-if="runningFor(a.startedAt, now) && a.alive"
            :class="ui.elapsed()"
            :title="`This worker started at ${a.startedAt} and has been running that long. The counter ticks every second. Workers are given a long ceiling — a real task takes tens of minutes.`"
            >{{ runningFor(a.startedAt, now) }}</span
          >
          <!-- Busy and stopped-being-anything look identical from the process table; they do not
               look identical here. -->
          <span
            v-if="quietFor(a, now)"
            :class="ui.quiet()"
            :title="quietTitle(a)"
            >quiet {{ quietFor(a, now) }}</span
          >
        </div>
        <div
          v-if="l.agents.length === 0 && l.phase !== LanePhase.working"
          :class="ui.hint()"
          :title="`No worker process is alive in the ${l.label.toLowerCase()} — nothing is being spent on it right now.`"
        >
          no worker running in this lane
        </div>
      </div>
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
        :class="ui.button({ intent: 'stop' })"
        :title="
          foreignWorkers > 0
            ? 'Ends the workers another VS Code window left running against this tracker — each asked to stop (SIGTERM), never killed outright — and puts the tasks above back in this board’s pool. This window’s own workers are not touched: that is what Stop workers does.'
            : 'Puts the tasks above back in this board’s pool, so the task lane can pick them up. Nothing is killed: no worker of this window is on them. The hand-back is written on each task’s work log, so whoever takes it continues from what the last attempt finished.'
        "
        :aria-label="otherLabel"
        @click="$emit('stopOtherSessions')"
      >
        {{ otherLabel }}
      </button>
    </div>
  </section>
</template>
