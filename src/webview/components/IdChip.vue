<script setup lang="ts">
  import { computed, ref } from 'vue';

  // A TRACKER ID ON SCREEN COPIES THE WHOLE ID. User report, 2026-10-03: clicking a task or message
  // id, even a shortened one, should copy the full id with its table prefix — `task:e8em3jkn…`, not
  // the six characters painted. A span, not a button: one of these sits inside the task row's
  // header button, and a button may not hold another.
  // `hint`: what the caller's hover already said about this id; the copy sentence follows it.
  const props = defineProps<{ kind: 'task' | 'message'; id: string; label?: string; hint?: string }>();

  const full = computed(() =>
    props.id.startsWith(`${props.kind}:`) ? props.id : `${props.kind}:${props.id}`,
  );
  const copied = ref(false);

  async function copy() {
    await navigator.clipboard.writeText(full.value);
    copied.value = true;
    setTimeout(() => (copied.value = false), 1200);
  }
</script>

<template>
  <span
    :class="['cursor-copy hover:underline', { 'text-emerald-400': copied }]"
    :title="copied ? `Copied ${full}` : `${props.hint ? `${props.hint} ` : ''}Click to copy ${full}.`"
    @click.stop.prevent="copy"
    >{{ props.label ?? props.id }}</span
  >
</template>
