<script setup lang="ts">
  import { computed } from 'vue';
  import { boardReady, NOT_READ_TITLE } from '../boot';
  import { BUSY_TITLE, controlKey, isBusy } from '../in-flight';

  /**
   * RETRY ONE OFF MODEL — user message, 2026-10-19: "We need a button to retry model (e.g. if I get
   * more tokens)." The same button on the board's out-of-budget list and on the Profiles tab, so
   * both send the same `retryModel` intent. `model` empty = the whole account is off.
   */
  const props = defineProps<{ profile: string; model: string }>();
  defineEmits<{ retry: [] }>();

  const busy = computed(() => isBusy(controlKey('retryModel', `${props.profile}:${props.model}`)));
  const who = computed(() => (props.model ? `${props.profile} (${props.model})` : props.profile));
</script>

<template>
  <button
    type="button"
    class="ml-2 rounded-md border border-zinc-600 px-2 py-0.5 text-[11px] font-medium text-zinc-200 transition-colors hover:bg-zinc-800 disabled:cursor-not-allowed disabled:opacity-40"
    :disabled="!boardReady || busy"
    :aria-busy="busy"
    :title="
      !boardReady
        ? NOT_READ_TITLE
        : busy
          ? BUSY_TITLE
          : `Use ${who} again now — say after you got more tokens. If it is still out of tokens, it is marked off again with a new return time.`
    "
    :aria-label="`Retry ${who}`"
    @click="$emit('retry')"
  >
    {{ busy ? 'Retrying…' : 'Retry' }}
  </button>
</template>
