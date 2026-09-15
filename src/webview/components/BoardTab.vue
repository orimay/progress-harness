<script setup lang="ts">
  import { tv } from 'tailwind-variants';
  import type { BoardSnapshot, WebviewIntent } from '../../shared/protocol.ts';
  import { isReady } from '../useBoard';
  import CountsGrid from './CountsGrid.vue';
  import LanePanel from './LanePanel.vue';
  import NextWorkModel from './NextWorkModel.vue';
  import TrackerRootPicker from './TrackerRootPicker.vue';
  import WorkersList from './WorkersList.vue';

  defineProps<{ snapshot: BoardSnapshot; send: (i: WebviewIntent) => void }>();

  const uiFn = tv({
    slots: {
      section: 'space-y-4',
      hint: 'rounded-xl border border-amber-500/30 bg-amber-500/10 p-3 text-[13px] text-amber-200',
      heading: 'text-xs font-semibold text-zinc-400 uppercase tracking-wide mb-2',
    },
  });

  const ui = uiFn();
</script>

<template>
  <div :class="ui.section()">
    <!-- FIRST on the tab: every count below it is only meaningful once the folder it counts is
         named, and picking the folder is how the user moves between projects. -->
    <TrackerRootPicker
      :snapshot="snapshot"
      :send="send"
    />

    <section
      v-if="!isReady(snapshot.dev)"
      :class="ui.hint()"
    >
      No worker profiles are bound yet. Open the <b>profiles</b> tab, add a Claude Code / opencode
      account, and bind the <b>triage</b> and <b>task</b> lanes.
    </section>

    <CountsGrid :counts="snapshot.counts" />
    <LanePanel
      :lane="snapshot.lane"
      @resubscribe="send({ type: 'resubscribe' })"
      @set-paused="send({ type: 'setPaused', paused: $event })"
    />
    <NextWorkModel
      :dev="snapshot.dev"
      :lane="snapshot.lane"
      :send="send"
    />

    <section>
      <h2 :class="ui.heading()">Workers</h2>
      <WorkersList :agents="snapshot.agents" />
    </section>
  </div>
</template>
