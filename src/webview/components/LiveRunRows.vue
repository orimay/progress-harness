<script setup lang="ts">
  import { onMounted, onUnmounted } from 'vue';
  import { controlLiveRun, liveRuns, loadLiveRuns } from '../live-runs';

  /** Live while shown: re-asked every few seconds. */
  const POLL_MS = 3000;
  let timer: ReturnType<typeof setInterval> | undefined;
  onMounted(() => {
    loadLiveRuns();
    timer = setInterval(loadLiveRuns, POLL_MS);
  });
  onUnmounted(() => clearInterval(timer));

  const btn = 'rounded border border-zinc-700 px-1.5 py-0.5 text-[11px] hover:bg-zinc-800';
</script>

<template>
  <div v-if="liveRuns.length" class="mb-2 space-y-1" role="group" aria-label="Live check runs">
    <div
      v-for="r in liveRuns"
      :key="r.pid"
      data-testid="live-run-row"
      class="flex items-center gap-2 flex-wrap rounded-lg border border-sky-800 px-2 py-1.5 text-xs"
      :title="`Check run ${r.pid} in ${r.cwd}. Overrule keeps it alive even if judged stuck; Stop ends it now.`"
    >
      <span>check run</span>
      <span class="font-mono text-[11px] text-zinc-400">pid {{ r.pid }}</span>
      <code class="font-mono text-[11px] text-zinc-400">{{ r.cmd }}</code>
      <span class="ml-auto flex gap-1">
        <button type="button" :class="btn" @click="controlLiveRun(r.pid, 'overrule')">Overrule</button>
        <button type="button" :class="btn" @click="controlLiveRun(r.pid, 'stop')">Stop</button>
      </span>
    </div>
  </div>
</template>
