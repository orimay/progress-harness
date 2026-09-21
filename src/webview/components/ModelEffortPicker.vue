<script setup lang="ts">
  import { tv } from 'tailwind-variants';
  import { computed } from 'vue';
  import type { ModelInfo } from '../../shared/protocol.ts';
  import {
    effortGroupLabel,
    effortLevelLabel,
    effortLevelTitle,
    modelBadges,
    modelSelectLabel,
    modelSelectTitle,
    modelTitle,
  } from '../useBoard';
  import HSelect from './HSelect.vue';

  const props = withDefaults(
    defineProps<{
      models: ModelInfo[];
      /** Currently bound model id. */
      value?: string;
      /** Currently bound effort level (null/'' = the CLI's own default). */
      effort?: null | string;
      disabled?: boolean;
      /**
       * A WRITE FROM THIS ROW IS IN FLIGHT. Distinct from `disabled`, which also covers a lane with
       * no account bound: `busy` is the mid-click state, and it is what the controls ANNOUNCE
       * (`aria-busy`) so a reader is told the row is saving rather than simply told it is off.
       */
      busy?: boolean;
      /**
       * WHICH LANE these controls govern, in the words the screen uses for it ("Task worker",
       * "Triage worker"). The board paints this picker twice on one tab, so every name below is
       * built from it: a control called just "Model" cannot say which of the two it sets.
       */
      lane?: string;
    }>(),
    { lane: 'next worker' },
  );

  const emit = defineEmits<{
    model: [model: string];
    /** Effort picked for a model — the model is carried so the bind stays atomic even right after
     *  a model change (the snapshot has not caught up yet when the level is clicked). */
    effort: [{ model: string; effort: string }];
  }>();

  /**
   * FLAT on purpose. Effort used to be a fly-out nested inside the model row, which made picking a
   * level a four-step gesture (open tab → open select → hover a model → click a level) and left the
   * chosen level invisible while the list was shut. Here the model list is one flat dropdown (open,
   * click: two clicks) and every level the bound model reports is an always-visible button next to
   * it — one click, and the current one is readable without opening anything.
   */

  // While the list belongs to another profile/backend (a rebind in flight) the bound id cannot be
  // in it. Show a cleared, disabled control rather than the old backend's options with a selection
  // that would not survive — the next snapshot swaps both at once.
  const valueInList = computed(() => !!props.value && props.models.some(m => m.id === props.value));

  const selected = computed(() => props.models.find(m => m.id === props.value));

  const options = computed(() =>
    props.models.map(m => ({
      value: m.id,
      label: modelTitle(m),
      detail: m.note,
      disabled: m.available === false,
      badges: modelBadges(m),
    })),
  );

  /** Only the levels the CLI reported FOR THIS MODEL, plus the "cli default" escape. Empty when the
   *  backend reports no effort support for it — then there is no row to click at all, instead of a
   *  setting that would do nothing. */
  const levels = computed(() => selected.value?.effortLevels ?? []);

  const levelButtons = computed(() =>
    ['', ...levels.value].map(l => ({
      value: l,
      label: l || 'cli default',
      /** The face of the button is a bare level word, so the name has to say what it does. */
      name: effortLevelLabel(props.lane, l),
      title: effortLevelTitle(props.lane, l),
    })),
  );

  const current = computed(() => props.effort ?? '');

  const pickEffort = (level: string) => {
    if (props.disabled || !selected.value) return;
    emit('effort', { model: selected.value.id, effort: level });
  };

  const uiFn = tv({
    slots: {
      wrap: 'space-y-1.5 min-w-0',
      row: 'flex items-center gap-2 min-w-0',
      caption: 'text-[11px] font-medium text-zinc-400 w-12 shrink-0',
      segmented: 'inline-flex items-center rounded-lg border border-zinc-700 overflow-hidden',
      level:
        'px-2 py-1 text-[11px] font-medium transition-colors border-l border-zinc-700 first:border-l-0',
      note: 'text-[11px] text-zinc-400',
    },
    variants: {
      on: {
        // A RAISED NEUTRAL, not a brand fill. `bg-violet-600` made the chosen effort level the
        // single loudest thing on the Profiles tab — louder than the account names and the role
        // headings — for a setting that is read far less often than either. Selection is shown
        // the way the tab bar shows it (a lighter surface and a heavier label), so colour is left
        // to carry meaning rather than rank.
        true: { level: 'bg-zinc-600 text-zinc-50 font-semibold' },
        false: { level: 'bg-zinc-800 text-zinc-300 hover:bg-zinc-700' },
      },
      off: {
        true: { level: 'opacity-50 cursor-not-allowed' },
      },
    },
    defaultVariants: { on: false },
  });

  const ui = uiFn();
</script>

<template>
  <div :class="ui.wrap()">
    <div :class="ui.row()">
      <span
        :class="ui.caption()"
        title="Which model the next worker in this lane runs on. Every entry lists its capabilities and limits, straight from your installed CLI."
        >Model</span
      >
      <HSelect
        width="grow"
        :value="valueInList ? (value ?? '') : ''"
        :options="options"
        :disabled="disabled || !models.length"
        :aria-busy="!!busy"
        :placeholder="busy ? 'saving…' : value ? 'loading…' : 'select a model…'"
        :aria-label="modelSelectLabel(lane)"
        :title="modelSelectTitle(lane)"
        @change="(v: string) => emit('model', v)"
      />
    </div>

    <div :class="ui.row()">
      <span
        :class="ui.caption()"
        title="How hard the model is told to think. Only the levels this model's own CLI reports are offered; it is passed through as Claude Code's --effort or opencode's --variant."
        >Effort</span
      >
      <span
        v-if="levels.length"
        :class="ui.segmented()"
        role="group"
        :aria-label="effortGroupLabel(lane)"
      >
        <button
          v-for="l in levelButtons"
          :key="l.value"
          type="button"
          :class="ui.level({ on: current === l.value, off: !!disabled })"
          :aria-pressed="current === l.value"
          :disabled="disabled"
          :aria-busy="!!busy"
          :aria-label="l.name"
          :title="l.title"
          @click="pickEffort(l.value)"
        >
          {{ l.label }}
        </button>
      </span>
      <span
        v-else-if="selected"
        :class="ui.note()"
        title="This model's CLI reported no effort/thinking levels for it, so there is nothing to choose — the CLI decides."
        >no effort levels for this model — the CLI decides</span
      >
      <span
        v-else
        :class="ui.note()"
        title="Effort levels belong to a model: pick a model first and its own levels appear here."
        >pick a model to see its effort levels</span
      >
    </div>
  </div>
</template>
