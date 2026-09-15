<script setup lang="ts">
  import { tv } from 'tailwind-variants';
  import { computed } from 'vue';
  import type { ModelInfo, Profile, RoleBinding, WorkerRole } from '../../shared/protocol.ts';
  import { backendLabel, profileLabel, profileSelectLabel, profileSelectTitle } from '../useBoard';
  import HSelect from './HSelect.vue';
  import ModelEffortPicker from './ModelEffortPicker.vue';

  const props = defineProps<{
    role: WorkerRole;
    label: string;
    hint: string;
    profiles: Profile[];
    binding: RoleBinding;
    models: ModelInfo[];
    offline: boolean;
    effort: null | string;
  }>();

  const emit = defineEmits<{
    profile: [name: string];
    model: [model: string];
    effort: [{ model: string; effort: string }];
  }>();

  const profileValue = computed(() =>
    props.binding.profile === 'off' ? '' : props.binding.profile,
  );
  const bound = computed(() => props.binding.profile !== 'off');

  const profileOptions = computed(() => [
    {
      value: '',
      label: 'off',
      detail: props.profiles.length
        ? 'leave this role unrun'
        : 'no account picked yet — choose one below',
    },
    // A profile IS an account, so the option reads as the account it runs as — never the stored
    // key, which is derived and means nothing to the user.
    ...props.profiles.map(p => ({
      value: p.name,
      label: profileLabel(p),
      detail: backendLabel(p.backend),
    })),
  ]);

  const onProfile = (value: string) => {
    emit('profile', value === '' ? 'off' : value);
  };

  const onModel = (model: string) => {
    if (bound.value) emit('model', model);
  };

  const onEffort = (eff: { model: string; effort: string }) => {
    if (bound.value) emit('effort', eff);
  };

  const uiFn = tv({
    slots: {
      block: 'space-y-1',
      head: 'flex items-center gap-2 flex-wrap',
      label: 'text-[13px] font-medium text-zinc-200',
      controls: 'space-y-1.5',
      controlRow: 'flex items-center gap-2 min-w-0',
      caption: 'text-[11px] font-medium text-zinc-400 w-12 shrink-0',
      hint: 'text-[11px] text-zinc-500',
      pill: 'inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium border whitespace-nowrap shrink-0',
    },
    variants: {
      tone: {
        warn: { pill: 'bg-rose-500/10 text-rose-300 border-rose-500/30' },
      },
    },
  });

  const ui = uiFn();
</script>

<template>
  <div :class="ui.block()">
    <div :class="ui.head()">
      <span :class="ui.label()">{{ label }}</span>
      <span
        v-if="offline && bound"
        :class="ui.pill({ tone: 'warn' })"
        title="The CLI for this profile's backend is unreachable — the model list below is a built-in sample, not this machine's live roster."
      >
        sample roster
      </span>
    </div>
    <div :class="ui.controls()">
      <div :class="ui.controlRow()">
        <span
          :class="ui.caption()"
          title="Which account/CLI profile runs this role — or off, to leave the role unrun."
          >Profile</span
        >
        <HSelect
          width="grow"
          :value="profileValue"
          :options="profileOptions"
          :aria-label="profileSelectLabel(label)"
          :title="profileSelectTitle(label)"
          @change="onProfile"
        />
      </div>
      <ModelEffortPicker
        :lane="`${label.toLowerCase()} worker`"
        :models="models"
        :value="binding.model"
        :effort="effort"
        :disabled="!bound"
        @model="onModel"
        @effort="onEffort"
      />
    </div>
    <div :class="ui.hint()">{{ hint }}</div>
  </div>
</template>
