<script setup lang="ts">
  /** The Skills tab: which skills and plugins agents get. Moved off the Profiles tab, which is about
   *  who the workers run as (msg:psjuhe4z4x9092a4whs8). */
  import type { BoardSnapshot, WebviewIntent } from '../../shared/protocol.ts';
  import AgentExtras from './AgentExtras.vue';

  defineProps<{
    snapshot: BoardSnapshot;
    send: (i: WebviewIntent) => void;
  }>();
</script>

<template>
  <AgentExtras
    v-if="snapshot.dev?.agentExtras"
    :extras="snapshot.dev.agentExtras"
    :send="send"
  />
  <p
    v-else
    class="text-[13px] text-zinc-450"
  >
    Reading the installed skills and plugins…
  </p>
</template>
