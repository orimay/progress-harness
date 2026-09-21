<script setup lang="ts">
  import { tv } from 'tailwind-variants';
  import { computed } from 'vue';
  import { type BoardOwnership, Ownership } from '../../shared/protocol.ts';
  import { BUSY_TITLE, controlKey, isBusy } from '../in-flight';
  import { canTakeOver, OWNERSHIP_COPY, TAKE_OVER_TITLE } from '../ownership';

  /**
   * THE BOARD, BLOCKED — what a window sees when it is not the window working this folder.
   *
   * It REPLACES the board rather than disabling it, on purpose. A greyed-out Continue button next
   * to live counts reads as a board that is broken; this reads as a board that belongs to somebody
   * else, which is what it is. The only control in it is **Take over**, and only in the one state
   * where pressing it does something (see `canTakeOver`).
   *
   * The heading and the paragraph are fixed copy (`ownership.ts`); the line under them is the
   * host's own sentence, which is the part that moves — how many workers are still finishing,
   * whether the other window has answered yet.
   */
  const props = defineProps<{ ownership: BoardOwnership }>();

  const emit = defineEmits<{ takeOver: [] }>();

  const copy = computed(() => OWNERSHIP_COPY[props.ownership.state]);
  const offered = computed(() => canTakeOver(props.ownership));
  const asking = computed(() => isBusy(controlKey('takeOverFolder')));

  const uiFn = tv({
    slots: {
      section: 'rounded-xl border p-5 space-y-3',
      heading: 'text-sm font-semibold',
      hint: 'text-[13px] leading-relaxed',
      detail: 'text-[12px]',
      button:
        'rounded-lg text-[12px] font-medium px-3 py-1.5 transition-colors disabled:opacity-40 disabled:cursor-progress',
    },
    variants: {
      /** `waiting` is this window's own press in progress; the other two are a state it did not
       *  choose, so they carry the warmer warning colour and it carries a neutral working one. */
      tone: {
        held: {
          section: 'border-amber-500/30 bg-amber-500/10',
          heading: 'text-amber-200',
          hint: 'text-amber-200/90',
          detail: 'text-amber-300/70',
          button: 'bg-amber-500/20 hover:bg-amber-500/30 text-amber-100',
        },
        working: {
          section: 'border-sky-500/30 bg-sky-500/10',
          heading: 'text-sky-200',
          hint: 'text-sky-200/90',
          detail: 'text-sky-300/70',
          button: 'bg-sky-500/20 hover:bg-sky-500/30 text-sky-100',
        },
      },
    },
  });

  const ui = computed(() =>
    uiFn({ tone: props.ownership.state === Ownership.waiting ? 'working' : 'held' }),
  );
</script>

<template>
  <section
    :class="ui.section()"
    aria-live="polite"
  >
    <h2 :class="ui.heading()">{{ copy.heading }}</h2>
    <p :class="ui.hint()">{{ copy.hint }}</p>
    <p :class="ui.detail()">{{ ownership.detail }}</p>
    <button
      v-if="offered"
      :class="ui.button()"
      :disabled="asking"
      :aria-busy="asking"
      :aria-label="
        asking
          ? 'Asking the other window to hand this folder over'
          : 'Take over — move the work in this folder to this window'
      "
      :title="asking ? BUSY_TITLE : TAKE_OVER_TITLE"
      @click="emit('takeOver')"
    >
      {{ asking ? 'Asking…' : 'Take over' }}
    </button>
  </section>
</template>
