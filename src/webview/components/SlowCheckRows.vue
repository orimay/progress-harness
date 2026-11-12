<script setup lang="ts">
  import { tv } from 'tailwind-variants';
  import { onMounted, onUnmounted, ref } from 'vue';
  import { loadSlowChecks, slowCheckElapsed, slowChecks } from '../slow-checks';

  /** Live while shown: re-asked every few seconds; elapsed ticks with it. */
  const POLL_MS = 3000;
  const now = ref(Date.now());
  let timer: ReturnType<typeof setInterval> | undefined;
  onMounted(() => {
    loadSlowChecks();
    timer = setInterval(() => {
      now.value = Date.now();
      loadSlowChecks();
    }, POLL_MS);
  });
  onUnmounted(() => clearInterval(timer));

  const style = tv({
    slots: {
      list: 'mb-2 space-y-1',
      row: 'flex flex-col gap-0.5 rounded-lg border border-zinc-800 px-2 py-1.5 text-xs',
      meta: 'flex items-center gap-2 flex-wrap',
      reason: 'text-zinc-300',
      mono: 'font-mono text-[11px] text-zinc-400',
    },
    variants: {
      state: {
        running: { row: 'border-sky-800' },
        retrying: { row: 'border-amber-700' },
        passed: { row: 'border-emerald-800' },
        reopened: { row: 'border-red-800' },
      },
    },
  });
  const ui = style();
</script>

<template>
  <div
    v-if="slowChecks.length"
    :class="ui.list()"
    role="group"
    aria-label="Slow checks queued on pinned snapshots"
  >
    <div
      v-for="c in slowChecks"
      :key="`${c.task}\u0000${c.cmd}`"
      data-testid="slow-check-row"
      :class="style({ state: c.state }).row()"
      :title="`Slow check for ${c.task}, queued ${c.queuedAt}. The harness judges it: a pass completes the task, a failure is retried once, then the task reopens with the output.`"
    >
      <div :class="ui.meta()">
        <span>slow check · {{ c.state }}</span>
        <span :class="ui.mono()">{{ slowCheckElapsed(c, now) }}</span>
        <span :class="ui.mono()">{{ c.task.replace(/^task:⟨?|⟩$/g, '') }}</span>
        <code :class="ui.mono()">{{ c.cmd }}</code>
      </div>
      <div :class="ui.reason()">{{ c.reason }}</div>
    </div>
  </div>
</template>
