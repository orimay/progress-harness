<script setup lang="ts">
  import { tv } from 'tailwind-variants';
  import { computed } from 'vue';
  import { PROSE_MEASURE } from '../hierarchy';
  import { BUSY_TITLE, controlKey, isBusy } from '../in-flight';
  import { activeTab } from '../nav';

  const props = defineProps<{
    message?: null | string;
    sticky?: boolean;
    stall?: boolean;
    /** An intent got no answer in time. Nothing was checked about the tracker, so the banner says
     *  only what happened — not that the tracker is down. */
    unanswered?: boolean;
  }>();

  const emit = defineEmits<{ retry: []; dismiss: [] }>();

  const tone = computed(() => (props.stall ? 'warn' : 'error'));

  /**
   * Retry sends `resubscribe`, which is a real round trip — and the case this banner is shown in is
   * exactly the case where it is slow. Pressing again while the first ask is unanswered queues a
   * second whole-board rebuild and tells the reader nothing, so the button says it is asking
   * instead. `applyFrame` sends the same intent when it detects a lost frame, so the button also
   * reports a re-read the board asked for on its own, which is the truth.
   */
  const retrying = computed(() => isBusy(controlKey('resubscribe')));

  const uiFn = tv({
    slots: {
      section: 'rounded-xl border p-3 space-y-2',
      row: 'flex items-start justify-between gap-2',
      corner: 'flex items-center gap-2 shrink-0',
      title: 'text-xs font-semibold mb-0.5',
      text: `text-[13px] break-words ${PROSE_MEASURE}`,
      note: `text-[11px] ${PROSE_MEASURE}`,
      button:
        'shrink-0 rounded-lg text-[11px] font-medium bg-zinc-800 hover:bg-zinc-700 px-2.5 py-1 transition-colors disabled:opacity-40 disabled:cursor-progress',
    },
    variants: {
      tone: {
        error: {
          section: 'border-rose-500/40 bg-rose-500/10',
          title: 'text-rose-300',
          text: 'text-rose-200/90',
          note: 'text-rose-300/70',
        },
        warn: {
          section: 'border-amber-500/30 bg-amber-500/10',
          title: 'text-amber-200',
          text: 'text-amber-200/90',
          note: 'text-amber-200/60',
        },
      },
    },
  });

  /** Profiles are local settings and stay editable while the tracker is down, but only the Profiles
   *  tab has them below the banner; every other tab gets the part that is true everywhere. */
  const note = computed(() =>
    props.unanswered
      ? 'What you did may still land — the board updates when it does.'
      : activeTab.value === 'profiles'
      ? 'You can still edit profiles below — workers resume once the tracker is healthy.'
      : 'Workers resume once the tracker is healthy.',
  );

  const ui = computed(() => uiFn({ tone: tone.value }));
</script>

<template>
  <section :class="ui.section()">
    <div :class="ui.row()">
      <div>
        <div :class="ui.title()">
          {{
            stall
              ? 'No reply from the tracker yet'
              : sticky
                ? 'Progress ran into a problem'
                : unanswered
                  ? 'No answer yet'
                  : 'Something went wrong'
          }}
        </div>
        <div
          v-if="message"
          :class="ui.text()"
        >
          {{ message }}
        </div>
      </div>
      <div :class="ui.corner()">
        <button
          :class="ui.button()"
          :disabled="retrying"
          :aria-busy="retrying"
          :aria-label="
            retrying ? 'Asking the tracker — waiting for a reply' : 'Retry — ask the tracker again'
          "
          :title="
            retrying
              ? BUSY_TITLE
              : `Ask the extension host to reconnect to this folder's tracker and send the board again. Nothing is lost by pressing it, and it can be pressed again once this ask has answered.`
          "
          @click="emit('retry')"
        >
          {{ retrying ? 'Asking…' : 'Retry' }}
        </button>
        <button
          v-if="message && !sticky"
          :class="ui.button()"
          aria-label="Dismiss — hide this message"
          title="Hide this message. It does not fix anything: the same message comes back if the problem happens again."
          @click="emit('dismiss')"
        >
          Dismiss
        </button>
      </div>
    </div>
    <div
      v-if="!stall"
      :class="ui.note()"
    >
      {{ note }}
    </div>
  </section>
</template>
