<script setup lang="ts">
  import { tv } from 'tailwind-variants';
  import { PROSE_MEASURE } from '../hierarchy';
  import { computed } from 'vue';
  import type { ModelInfo, Profile, RoleBinding, WorkerRole } from '../../shared/protocol.ts';
  import { BUSY_TITLE, controlKey, isBusy } from '../in-flight';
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

  /** An account is bound but no model is picked yet — the state a profile switch now leaves behind.
   *  The lane does not run in it (the host refuses to spawn a modelless binding), and a row that
   *  looked bound while quietly running nothing is the confusing half of that. */
  const needsModel = computed(() => bound.value && !props.binding.model);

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

  /**
   * ONE KEY FOR THE WHOLE ROW. All three controls here — account, model, effort — send the same
   * `setRoleBinding` intent for this role, and the later two are sent WITH the current binding read
   * off the snapshot (`onModel` re-sends `b.profile`). So while one is unanswered the other two are
   * reading a binding the host has already been told to replace, and a press on either would send
   * the stale half back. The row saves as one thing, so it waits as one thing.
   */
  const busy = computed(() => isBusy(controlKey('setRoleBinding', props.role)));

  const uiFn = tv({
    slots: {
      block: 'space-y-1.5',
      head: 'flex items-center gap-2 flex-wrap',
      // Triage / Task / Validate are the headings of this panel's three groups, and were set at
      // 13px/500 zinc-200 — the same as the values in the controls they head.
      label: 'text-sm font-semibold text-zinc-100',
      controls: 'space-y-1.5',
      controlRow: 'flex items-center gap-2 min-w-0',
      caption: 'text-[11px] font-medium text-zinc-400 w-12 shrink-0',
      hint: `text-[11px] text-zinc-450 ${PROSE_MEASURE}`,
      pill: 'inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium border whitespace-nowrap shrink-0',
    },
    variants: {
      tone: {
        warn: { pill: 'bg-rose-500/10 text-rose-300 border-rose-500/30' },
        saving: { pill: 'bg-sky-500/10 text-sky-300 border-sky-500/30' },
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
      <span
        v-if="needsModel"
        :class="ui.pill({ tone: 'warn' })"
        title="This role is bound to an account but no model is picked, so it runs nothing. Pick a model below and this lane starts on its own."
      >
        pick a model — this lane stays unrun
      </span>
      <!-- The visible half of the wait. The three controls below go quiet at the same moment, and
           without this the row would simply stop responding with nothing saying why. -->
      <span
        v-if="busy"
        :class="ui.pill({ tone: 'saving' })"
        :title="BUSY_TITLE"
        >saving…</span
      >
    </div>
    <div
      :class="ui.controls()"
      :aria-busy="busy"
    >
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
          :disabled="busy"
          :aria-busy="busy"
          :aria-label="profileSelectLabel(label)"
          :title="busy ? BUSY_TITLE : profileSelectTitle(label)"
          @change="onProfile"
        />
      </div>
      <ModelEffortPicker
        :lane="`${label.toLowerCase()} worker`"
        :models="models"
        :value="binding.model"
        :effort="effort"
        :disabled="!bound || busy"
        :busy="busy"
        @model="onModel"
        @effort="onEffort"
      />
    </div>
    <div :class="ui.hint()">{{ hint }}</div>
  </div>
</template>
