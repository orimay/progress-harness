<script setup lang="ts">
  import { computed } from 'vue';
  import { tv } from 'tailwind-variants';
  import { LanePhase, type LaneState } from '../../shared/protocol.ts';

  const props = defineProps<{ lane: LaneState }>();

  defineEmits<{ resubscribe: []; setPaused: [boolean] }>();

  const uiFn = tv({
    slots: {
      panel: 'rounded-xl border border-zinc-800/70 bg-zinc-900/40 p-3',
      row: 'flex items-center gap-2 flex-wrap mb-2',
      title: 'text-xs text-zinc-400 mr-1',
      wait: 'text-xs text-zinc-500 ml-auto',
      actions: 'flex gap-2 flex-wrap items-center',
      hint: 'text-xs text-zinc-500',
      finishing: 'text-xs text-amber-300',
      pill: 'inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium border whitespace-nowrap',
      button: 'rounded-lg text-xs font-medium shrink-0 px-3 py-1.5',
    },
    variants: {
      tone: {
        working: { pill: 'bg-sky-500/10 text-sky-300 border-sky-500/30' },
        held: { pill: 'bg-rose-500/10 text-rose-300 border-rose-500/30' },
        paused: { pill: 'bg-amber-500/10 text-amber-300 border-amber-500/30' },
        idle: { pill: 'bg-zinc-500/10 text-zinc-400 border-zinc-500/30' },
      },
      intent: {
        primary: { button: 'bg-sky-600 hover:bg-sky-500' },
        resume: { button: 'bg-emerald-600 hover:bg-emerald-500' },
        secondary: { button: 'bg-zinc-700 hover:bg-zinc-600' },
      },
    },
    defaultVariants: { tone: 'idle', intent: 'secondary' },
  });

  const ui = uiFn();

  /** One sentence per phase, so a status word never has to be guessed at. `held` and `paused` are
   *  different situations and get different explanations: one needs a fix, the other is a switch. */
  const PHASE_TITLE: Record<LanePhase, string> = {
    idle: 'attached and watching — nothing to do right now',
    working: 'a worker is running in this lane',
    held: 'cannot start a worker — bind this lane in the Profiles tab, then press Refresh board',
    paused: 'automatic spawning is switched off — press Continue work to start this lane',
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

  const lanes = computed(() => [
    { key: 'task', label: 'task', phase: props.lane.task },
    { key: 'triage', label: 'triage', phase: props.lane.triage },
  ]);
</script>

<template>
  <section :class="ui.panel()">
    <div :class="ui.row()">
      <span :class="ui.title()">Lane</span>
      <span
        v-for="l in lanes"
        :key="l.key"
        :class="ui.pill({ tone: l.phase })"
        :title="PHASE_TITLE[l.phase]"
        >{{ l.label }} · {{ l.phase }}</span
      >
      <span
        v-if="props.lane.waitingAgent"
        :class="ui.wait()"
        >waiting on {{ props.lane.waitingAgent }}</span
      >
    </div>
    <div :class="ui.actions()">
      <button
        v-if="props.lane.paused"
        :class="ui.button({ intent: 'resume' })"
        :title="continueAction.title"
        @click="$emit('setPaused', false)"
      >
        {{ continueAction.label }}
      </button>
      <button
        v-else
        :class="ui.button({ intent: 'primary' })"
        title="Stop spawning new workers in both lanes. A worker already running is left to finish."
        @click="$emit('setPaused', true)"
      >
        Pause workers
      </button>
      <button
        :class="ui.button({ intent: 'secondary' })"
        @click="$emit('resubscribe')"
      >
        Refresh board
      </button>
      <span
        v-if="props.lane.finishing"
        :class="ui.finishing()"
        >Paused. No new worker will start — the one already running is finishing first.</span
      >
      <span
        v-else-if="props.lane.paused"
        :class="ui.hint()"
        >Nothing is running. Opening this board never starts a worker — work begins when you press
        the button above, and this window remembers that choice for this workspace.</span
      >
      <span
        v-else
        :class="ui.hint()"
        >Both lanes run by themselves — one triage worker per unprocessed message, one task worker
        per servable task, one at a time in each lane.</span
      >
    </div>
  </section>
</template>
