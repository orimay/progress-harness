<script setup lang="ts">
  import { tv } from 'tailwind-variants';
  import { computed, ref } from 'vue';
  import { PROSE_MEASURE } from '../hierarchy';
  import type { BoardSnapshot, LaneRole, WebviewIntent } from '../../shared/protocol.ts';
  import {
    effortIntent,
    fallbackChoice,
    laneSteps,
    modelIntent,
    modelsForProfile,
    runningStep,
    stepOffIntent,
  } from '../useBoard';
  import LaneStepRow from './LaneStepRow.vue';

  /**
   * ONE LANE'S CHAIN, TOP TO BOTTOM — user ruling, 2026-09-24: "each lane should have its own set
   * of profile/model fallbacks … Of course, via a nice UI. Then we don't need complex fallback
   * editor. And we can disable profiles or these rows individually, just causing them to fallback
   * rather than disappear."
   *
   * The list IS the order the lane tries: row 1 is what it runs, and each row below it is what it
   * falls to when everything above cannot serve. So every gesture here — reorder, switch a row off,
   * remove it — is a direct edit of that order, and the card never has to explain a separate graph.
   *
   * DRAFTS LIVE HERE AND NOWHERE ELSE. A row being filled in has an account and no model yet, and a
   * step with no model is not a step (`LaneStep`), so it stays in this component until its model is
   * picked and never reaches settings half-written.
   */
  const props = defineProps<{
    dev: BoardSnapshot['dev'] | undefined;
    role: LaneRole;
    label: string;
    hint: string;
    send: (i: WebviewIntent) => void;
  }>();

  const steps = computed(() => laneSteps(props.dev, props.role));
  const running = computed(() => runningStep(props.dev, props.role));
  const profiles = computed(() => props.dev?.profiles ?? []);
  const lane = computed(() => `${props.label.toLowerCase()} worker`);

  /** Account picked, model not yet — by row index. `steps.length` is the row being added. */
  const drafts = ref<Record<number, string>>({});

  /** True while the bottom row is open for a new step. */
  const adding = ref(false);

  const rows = computed(() => {
    const list = steps.value.map((step, index) => ({ index, step }));
    return adding.value ? [...list, { index: steps.value.length, step: null }] : list;
  });

  const profileOf = (index: number): string =>
    drafts.value[index] || (steps.value[index]?.profile ?? '');

  const modelsFor = (index: number) =>
    modelsForProfile(props.dev, profileOf(index), drafts.value[index] ? '' : steps.value[index]?.model);

  const offlineFor = (index: number) => {
    const backend = profiles.value.find(p => p.name === profileOf(index))?.backend;
    return backend ? fallbackChoice(props.dev, backend) : false;
  };

  const onProfile = (index: number, name: string) => {
    // A NEW ACCOUNT CARRIES NO MODEL OVER — the two backends share no model ids, and even within
    // one the stored id may be something this account cannot run. The row goes back to asking.
    drafts.value = { ...drafts.value, [index]: name };
  };

  const onModel = (index: number, model: string) => {
    const profile = profileOf(index);
    if (!profile) return;
    props.send(modelIntent({ dev: props.dev, role: props.role, index, profile, model }));
    const { [index]: _drafted, ...rest } = drafts.value;
    drafts.value = rest;
    if (index === steps.value.length) adding.value = false;
  };

  const onEffort = (index: number, pick: { model: string; effort: string }) => {
    const profile = profileOf(index);
    if (!profile) return;
    props.send(effortIntent({ role: props.role, index, profile, pick }));
  };

  const onOff = (index: number, off: boolean) => {
    props.send(stepOffIntent(props.role, index, off));
  };

  const onMove = (index: number, to: number) => {
    props.send({ type: 'moveLaneStep', role: props.role, from: index, to });
  };

  const onRemove = (index: number) => {
    props.send({ type: 'removeLaneStep', role: props.role, index });
  };

  const uiFn = tv({
    slots: {
      block: 'space-y-1.5',
      head: 'flex items-center gap-2 flex-wrap',
      label: 'text-sm font-semibold text-zinc-100',
      list: 'space-y-1.5',
      hint: `text-[11px] text-zinc-450 ${PROSE_MEASURE}`,
      none: 'text-xs text-zinc-400',
      add: 'px-2 py-0.5 rounded-md bg-zinc-800 hover:bg-zinc-700 text-[11px] text-zinc-200 border border-zinc-700 disabled:opacity-40',
    },
  });

  const ui = uiFn();
</script>

<template>
  <div :class="ui.block()">
    <div :class="ui.head()">
      <span :class="ui.label()">{{ label }}</span>
      <button
        :class="ui.add()"
        :disabled="adding || !profiles.length"
        :aria-label="`Add a fallback row to the ${lane} chain`"
        title="Add a row at the bottom of this lane's chain. The lane falls to it when every row above cannot serve — capped, signed out, switched off, or unable to do what the work needs."
        @click="adding = true"
      >
        + add fallback
      </button>
    </div>
    <div :class="ui.list()">
      <div
        v-if="!rows.length"
        :class="ui.none()"
      >
        This lane runs nothing — add a row and pick the account and model it should run.
      </div>
      <LaneStepRow
        v-for="r in rows"
        :key="r.index"
        :dev="dev"
        :role="role"
        :lane="lane"
        :index="r.index"
        :step="r.step"
        :draft-profile="drafts[r.index] ?? ''"
        :profiles="profiles"
        :models="modelsFor(r.index)"
        :switched-off="dev?.disabledProfiles ?? []"
        :running="running"
        :count="steps.length"
        :offline="offlineFor(r.index)"
        @profile="(name: string) => onProfile(r.index, name)"
        @model="(model: string) => onModel(r.index, model)"
        @effort="(eff: { model: string; effort: string }) => onEffort(r.index, eff)"
        @off="(off: boolean) => onOff(r.index, off)"
        @account="(name: string) => send({ type: 'setProfileEnabled', profile: name, enabled: true })"
        @move="(to: number) => onMove(r.index, to)"
        @remove="onRemove(r.index)"
      />
    </div>
    <div :class="ui.hint()">{{ hint }}</div>
  </div>
</template>
