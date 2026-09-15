<script setup lang="ts">
  import { tv } from 'tailwind-variants';
  import { computed } from 'vue';
  import type { Profile, ProfileBackend } from '../../shared/protocol.ts';
  import { accountLabel } from '../useBoard';
  import HSelect from './HSelect.vue';

  const props = defineProps<{
    draft: Profile;
    editName: null | string;
    accounts: { name: string; account?: string }[];
  }>();

  defineEmits<{ save: []; cancel: []; refresh: [] }>();

  const accounts = computed(() => props.accounts.filter(a => a.name !== ''));

  const backendOptions = computed(() => [
    { value: 'claude', label: 'claude', detail: 'Claude Code CLI' },
    { value: 'opencode', label: 'opencode', detail: 'opencode CLI' },
  ]);

  const accountOptions = computed(() => [
    { value: '', label: 'Default sign-in', detail: 'the stored default account' },
    ...accounts.value.map((a) => ({
      value: a.name,
      label: accountLabel(a),
      detail: `profile ${a.name}`,
    })),
  ]);

  const onBackend = (v: string) => {
    props.draft.backend = v as ProfileBackend;
  };

  const onClaudeAccount = (v: string) => {
    props.draft.claudeProfile = v;
  };

  const uiFn = tv({
    slots: {
      section: 'space-y-3',
      title: 'text-xs font-semibold text-zinc-400 uppercase tracking-wide',
      grid: 'grid grid-cols-1 sm:grid-cols-2 gap-3',
      field: 'block min-w-0',
      label: 'mb-1 block text-[11px] font-medium text-zinc-400',
      input:
        'w-full px-2.5 py-1.5 rounded-lg bg-zinc-950 border border-zinc-800 text-[13px] text-zinc-100 placeholder:text-zinc-600 focus:outline-none focus:border-zinc-600 transition-colors disabled:opacity-60',
      helper: 'text-[11px] text-zinc-600',
      actions: 'flex gap-2 flex-wrap items-center',
      button: 'rounded-lg text-xs font-medium px-3 py-1.5 transition-colors',
    },
    variants: {
      intent: {
        primary: { button: 'bg-sky-600 hover:bg-sky-500 text-white' },
        secondary: { button: 'bg-zinc-700 hover:bg-zinc-600' },
        ghost: { button: 'bg-zinc-800/80 hover:bg-zinc-700 text-zinc-300' },
      },
    },
    defaultVariants: { intent: 'primary' },
  });

  const ui = uiFn();
</script>

<template>
  <section :class="ui.section()">
    <h2 :class="ui.title()">{{ editName ? `Edit profile · ${editName}` : 'Add a profile' }}</h2>

    <div :class="ui.grid()">
      <label :class="ui.field()">
        <span :class="ui.label()">Name</span>
        <input
          v-model="draft.name"
          :disabled="!!editName"
          :class="ui.input()"
          placeholder="e.g. work"
        />
      </label>

      <label :class="ui.field()">
        <span :class="ui.label()">Backend</span>
        <HSelect
          width="grow"
          :value="draft.backend"
          :options="backendOptions"
          @change="onBackend"
        />
      </label>

      <label
        v-if="draft.backend === 'claude'"
        :class="ui.field()"
      >
        <span :class="ui.label()">Claude account</span>
        <HSelect
          width="grow"
          :value="draft.claudeProfile ?? ''"
          :options="accountOptions"
          title="Which signed-in Claude Code account runs this profile's workers"
          @change="onClaudeAccount"
        />
      </label>
    </div>

    <div :class="ui.actions()">
      <button
        :class="ui.button({ intent: 'primary' })"
        @click="$emit('save')"
      >
        {{ editName ? 'Save profile' : 'Add profile' }}
      </button>
      <button
        v-if="editName"
        :class="ui.button({ intent: 'secondary' })"
        @click="$emit('cancel')"
      >
        Cancel
      </button>
      <button
        :class="ui.button({ intent: 'ghost' })"
        @click="$emit('refresh')"
      >
        Refresh accounts
      </button>
    </div>

    <div :class="ui.helper()">
      Workers run through the signed-in CLI — no API keys are stored by this extension. Bind this
      profile's models to the <b>triage</b>, <b>task</b> and <b>validate</b> roles in “Who does each
      kind of work” above.
    </div>
  </section>
</template>