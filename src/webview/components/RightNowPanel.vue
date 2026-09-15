<script setup lang="ts">
  import { tv } from 'tailwind-variants';
  import { computed } from 'vue';
  import { LanePhase, type BoardAgent, type LaneState } from '../../shared/protocol.ts';
  import { heldTitle, LANE_COPY, ROLE_TITLE, workerAliveTitle } from '../useBoard';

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
  const props = defineProps<{ lane: LaneState; agents: BoardAgent[] }>();

  defineEmits<{ resubscribe: []; setPaused: [boolean] }>();

  const uiFn = tv({
    slots: {
      panel: 'rounded-xl border border-zinc-800/70 bg-zinc-900/40 p-3 space-y-3',
      head: 'flex items-baseline gap-2 flex-wrap',
      title: 'text-xs font-semibold text-zinc-400 uppercase tracking-wide',
      status: 'text-[13px] font-medium',
      actions: 'flex gap-2 flex-wrap items-center',
      button: 'rounded-lg text-xs font-medium shrink-0 px-3 py-1.5',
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

  /** The phase word as it is PAINTED. `paused`/`idle` are this tool's words; these are the user's. */
  const PHASE_LABEL: Record<LanePhase, string> = {
    idle: 'watching for work',
    working: 'working',
    held: 'cannot start',
    paused: 'stopped',
  };

  /** Keep a task summary readable inside a button without hiding which task it names. */
  function clamp(text: string, max = 52): string {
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
      return {
        label: `Continue work on “${clamp(next.taskSummary)}”`,
        title:
          `Start both lanes. The task lane picks up ${next.taskId ?? 'the next servable task'} — ` +
          `“${next.taskSummary}” — and the triage lane takes any unprocessed message. ` +
          'One worker at a time per lane.',
      };
    }
    if (messages > 0) {
      return {
        label: `Continue work — triage ${waiting}`,
        title:
          `Start both lanes. No task is servable right now, so the triage lane goes first on the ${waiting}; ` +
          'the task lane starts the moment triage files something servable.',
      };
    }
    return {
      label: 'Start watching for work',
      title:
        'Start both lanes. Nothing is servable and no message is waiting, so no worker spawns yet — ' +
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
        text: 'Stopping — the worker already running is finishing first',
        title:
          'Pause never kills a worker mid-edit: it stops the NEXT one. The one already running is left to return on its own.',
      };
    if (props.lane.paused)
      return {
        tone: 'paused' as const,
        text: 'Stopped — nothing is running',
        title:
          'No worker is running and none will start on its own. Work begins when you press the button below.',
      };
    return {
      tone: 'idle' as const,
      text: 'Watching for work — nothing to pick up yet',
      title:
        'Both lanes are attached and will pick work up by themselves as soon as a task or a message arrives.',
    };
  });

  /** One row per lane, carrying what the lane is for, what it is doing, and who is doing it. */
  const lanes = computed(() =>
    LANE_COPY.map(copy => {
      const role = copy.role === 'task' ? 'task' : 'triage';
      const phase = props.lane[role];
      // The supervisor's own sentence, only while this lane is the one that is held.
      const reason = phase === LanePhase.held ? props.lane.heldReason?.[role] : undefined;
      return {
        ...copy,
        phase,
        reason,
        phaseTitle: phase === LanePhase.held ? heldTitle(reason) : PHASE_TITLE[phase],
        agents: props.agents.filter(a => a.role === copy.role),
      };
    }),
  );

  /** Workers in a role no lane row shows (today: `validate`), so none is ever silently dropped. */
  const otherAgents = computed(() =>
    props.agents.filter(a => !LANE_COPY.some(l => l.role === a.role)),
  );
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
        title="Stop spawning new workers in both lanes. A worker already running is left to finish — pause never interrupts work mid-edit."
        aria-label="Pause workers — stop starting new ones"
        @click="$emit('setPaused', true)"
      >
        Pause workers
      </button>
      <button
        :class="ui.button({ intent: 'secondary' })"
        title="Re-read the tracker and rebuild this board from scratch. Use it if the numbers look stale, or after binding a lane on the Profiles tab."
        aria-label="Refresh board — re-read the tracker and repaint"
        @click="$emit('resubscribe')"
      >
        Refresh board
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
      Both lanes run by themselves — one triage worker per unprocessed message, one task worker per
      ready task, one at a time in each lane.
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
          <span
            :class="ui.brief()"
            :title="`This worker was briefed with task ${a.briefed ?? '(none)'} and works only on it until it returns.`"
            >briefed on {{ a.briefed ?? 'nothing yet' }}</span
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
  </section>
</template>
