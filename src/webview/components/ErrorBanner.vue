<script setup lang="ts">
  import { tv } from 'tailwind-variants';
  import { computed } from 'vue';

  const props = defineProps<{
    message?: null | string;
    sticky?: boolean;
    stall?: boolean;
  }>();

  const emit = defineEmits<{ retry: []; dismiss: [] }>();

  const tone = computed(() => (props.stall ? 'warn' : 'error'));

  const uiFn = tv({
    slots: {
      section: 'rounded-xl border p-3 space-y-2',
      row: 'flex items-start justify-between gap-2',
      corner: 'flex items-center gap-2 shrink-0',
      title: 'text-xs font-semibold mb-0.5',
      text: 'text-[13px] break-words',
      note: 'text-[11px]',
      button:
        'shrink-0 rounded-lg text-[11px] font-medium bg-zinc-800 hover:bg-zinc-700 px-2.5 py-1 transition-colors',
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
                ? 'Progress Harness ran into a problem'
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
          aria-label="Retry — ask the tracker again"
          title="Ask the extension host to reconnect to this folder's tracker and send the board again. Nothing is lost by pressing it, and it can be pressed repeatedly."
          @click="emit('retry')"
        >
          Retry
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
      You can still edit profiles below — workers resume once the tracker is healthy.
    </div>
  </section>
</template>
