<script setup lang="ts">
  import { tv } from 'tailwind-variants';
  import type { BoardSnapshot, Profile } from '../../shared/protocol.ts';
  import { accountLabel, backendLabel, fallbackChoice, modelChoicesFor } from '../useBoard';
  import ProfileCard from './ProfileCard.vue';

  const props = defineProps<{ dev: BoardSnapshot['dev'] | undefined }>();

  defineEmits<{ setActive: [name: string]; edit: [p: Profile]; delete: [name: string] }>();

  const uiFn = tv({
    slots: {
      list: 'space-y-2',
      empty: 'text-xs text-zinc-600 bg-zinc-900/40 border border-zinc-800/70 rounded-xl p-3',
    },
  });

  const ui = uiFn();
</script>

<template>
  <div :class="ui.list()">
    <div
      v-if="!props.dev?.profiles.length"
      :class="ui.empty()"
    >
      No profiles configured.
    </div>

    <ProfileCard
      v-for="p in props.dev?.profiles ?? []"
      :key="p.name"
      :name="p.name"
      :backend="p.backend"
      :account-label="accountLabel({ name: p.claudeProfile ?? '', account: p.account })"
      :backend-label="backendLabel(p.backend)"
      :model-count="modelChoicesFor(props.dev, p.backend).length"
      :offline="fallbackChoice(props.dev, p.backend)"
      :backend-ok="p.backend === 'claude' || (props.dev?.opencodeAvailable ?? false)"
      :active="(props.dev?.activeProfile ?? '') === p.name"
      @set-active="$emit('setActive', p.name)"
      @edit="$emit('edit', p)"
      @delete="$emit('delete', p.name)"
    />
  </div>
</template>