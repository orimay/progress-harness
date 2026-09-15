<script setup lang="ts">
  import { tv } from 'tailwind-variants';
  import { computed } from 'vue';
  import type {
    BoardSnapshot,
    LaneState,
    WebviewIntent,
    WorkerRole,
  } from '../../shared/protocol.ts';
  import {
    bindingFor,
    effortFor,
    effortIntent,
    modelIntent,
    modelsLoading,
    optionsFor,
  } from '../useBoard';
  import ModelEffortPicker from './ModelEffortPicker.vue';

  /**
   * Model + effort for the work ABOUT TO BE DONE, on the tab the panel opens on. It sits next to
   * the Continue work action because that is where the decision is made: the two lanes that button
   * starts are the two lanes shown here, and each one's model and effort are readable — and
   * changeable — without opening a dropdown first, let alone another tab.
   *
   * RUNTIME SEMANTICS, said on screen rather than left to be discovered: a worker is a subprocess
   * whose model is fixed on its command line when it starts, so a change here can only ever reach
   * the NEXT worker. It never stops, kills or retargets the one already running — exactly the
   * wording pause uses for the same reason (see `LaneState.finishing`). Without saying so, a
   * change made while a worker is mid-run reads as a control that did nothing.
   */
  const props = defineProps<{
    dev: BoardSnapshot['dev'] | undefined;
    lane: LaneState;
    send: (i: WebviewIntent) => void;
  }>();

  const LANES: { role: WorkerRole; label: string; does: string }[] = [
    { role: 'task', label: 'Task worker', does: 'does the work on the next servable task' },
    {
      role: 'triage',
      label: 'Triage worker',
      does: 'turns the next unprocessed message into tasks and questions',
    },
  ];

  const rows = computed(() =>
    LANES.map(l => {
      const binding = bindingFor(props.dev, l.role);
      const bound = !!binding && binding.profile !== 'off';
      return {
        ...l,
        bound,
        profile: bound ? binding.profile : null,
        models: optionsFor(props.dev, l.role),
        model: binding?.model,
        effort: effortFor(props.dev, l.role),
        /** True while a worker holds this lane — the sentence that follows has to change then. */
        running: props.lane[l.role] === 'working',
      };
    }),
  );

  const anyRunning = computed(() => rows.value.some(r => r.running));

  const onModel = (role: WorkerRole, model: string) => {
    const intent = modelIntent(props.dev, role, model);
    if (intent) props.send(intent);
  };

  const onEffort = (role: WorkerRole, pick: { model: string; effort: string }) => {
    const intent = effortIntent(props.dev, role, pick);
    if (intent) props.send(intent);
  };

  const uiFn = tv({
    slots: {
      panel: 'rounded-xl border border-zinc-800/70 bg-zinc-900/40 p-3 space-y-3',
      head: 'flex items-baseline gap-2 flex-wrap',
      title: 'text-xs font-semibold text-zinc-400 uppercase tracking-wide',
      semantics: 'text-[11px]',
      lanes: 'grid gap-3 sm:grid-cols-2',
      lane: 'space-y-1.5 min-w-0',
      laneHead: 'flex items-center gap-2 flex-wrap',
      laneLabel: 'text-[13px] font-medium text-zinc-200',
      pill: 'inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium border whitespace-nowrap',
      does: 'text-[11px] text-zinc-500',
      unbound: 'text-[11px] text-amber-300',
    },
    variants: {
      tone: {
        running: {
          pill: 'bg-sky-500/10 text-sky-300 border-sky-500/30',
          semantics: 'text-amber-300',
        },
        idle: {
          pill: 'bg-zinc-500/10 text-zinc-400 border-zinc-500/30',
          semantics: 'text-zinc-500',
        },
      },
    },
    defaultVariants: { tone: 'idle' },
  });

  const ui = uiFn();
</script>

<template>
  <section :class="ui.panel()">
    <div :class="ui.head()">
      <span
        :class="ui.title()"
        title="The model and effort the next worker of each lane will be started with — the work about to be done."
        >Model for the work about to be done</span
      >
      <span
        v-if="anyRunning"
        :class="ui.semantics({ tone: 'running' })"
        title="A worker is a subprocess with its model fixed on its command line, so it cannot be moved to another model. Changing this setting starts the NEXT worker on it; the running one is left alone and finishes its task."
        >A worker is running. Changing these applies to the NEXT worker — the running one keeps the
        model it started with and is never stopped or retargeted.</span
      >
      <span
        v-else
        :class="ui.semantics()"
        title="A worker is started with its model on its command line, so this choice is read at spawn time — the moment the next worker starts, in either lane."
        >Read when the next worker starts. Changing it never stops or retargets a worker already
        running.</span
      >
    </div>

    <div :class="ui.lanes()">
      <div
        v-for="r in rows"
        :key="r.role"
        :class="ui.lane()"
      >
        <div :class="ui.laneHead()">
          <span :class="ui.laneLabel()">{{ r.label }}</span>
          <span
            v-if="r.running"
            :class="ui.pill({ tone: 'running' })"
            title="A worker is running in this lane right now. It keeps the model and effort it was started with until it returns."
            >running now</span
          >
          <span
            v-if="r.profile"
            :class="ui.pill()"
            :title="`This lane runs as the “${r.profile}” profile — change which profile in the Profiles tab.`"
            >{{ r.profile }}</span
          >
        </div>
        <div :class="ui.does()">{{ r.does }}</div>
        <ModelEffortPicker
          v-if="r.bound"
          :lane="r.label.toLowerCase()"
          :models="r.models"
          :value="r.model"
          :effort="r.effort"
          :disabled="modelsLoading(dev)"
          @model="(model: string) => onModel(r.role, model)"
          @effort="(pick: { model: string; effort: string }) => onEffort(r.role, pick)"
        />
        <div
          v-else
          :class="ui.unbound()"
          title="This lane has no profile bound, so there is no model to choose yet — bind it in the Profiles tab."
        >
          No profile bound — bind this lane in the <b>profiles</b> tab, then its model and effort
          appear here.
        </div>
      </div>
    </div>
  </section>
</template>
