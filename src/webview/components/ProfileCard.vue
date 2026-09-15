<script setup lang="ts">
  import { computed } from 'vue';
  import { tv } from 'tailwind-variants';
  import type { ProfileBackend } from '../../shared/protocol.ts';

  const props = defineProps<{
    name: string;
    backend: ProfileBackend;
    accountLabel: string;
    backendLabel: string;
    modelCount: number;
    backendOk: boolean;
    active: boolean;
    offline: boolean;
  }>();

  defineEmits<{ setActive: []; edit: []; delete: [] }>();

  const initial = computed(() => (props.name.trim().charAt(0) || '?').toUpperCase());

  const uiFn = tv({
    slots: {
      card: 'flex gap-3 rounded-xl border p-3 transition-colors',
      avatar:
        'w-9 h-9 shrink-0 rounded-lg flex items-center justify-center text-sm font-bold select-none',
      body: 'min-w-0 flex-1 space-y-1.5',
      head: 'flex items-center gap-2 flex-wrap',
      name: 'text-sm font-semibold',
      pill: 'inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium border whitespace-nowrap',
      actions: 'flex items-center gap-1.5 ml-auto',
      button: 'rounded-md text-[11px] font-medium px-2 py-1 transition-colors',
      meta: 'text-[11px] text-zinc-500',
    },
    variants: {
      active: {
        true: { card: 'border-sky-500/40 bg-sky-500/5' },
        false: { card: 'border-zinc-800/70 bg-zinc-900/40 hover:border-zinc-700' },
      },
      backend: {
        claude: { avatar: 'bg-violet-500/15 text-violet-300 border border-violet-500/25' },
        opencode: { avatar: 'bg-sky-500/15 text-sky-300 border border-sky-500/25' },
      },
      tone: {
        ok: { pill: 'bg-emerald-500/10 text-emerald-300 border-emerald-500/30' },
        warn: { pill: 'bg-rose-500/10 text-rose-300 border-rose-500/30' },
        neutral: { pill: 'bg-zinc-500/10 text-zinc-400 border-zinc-500/30' },
        active: { pill: 'bg-sky-500/10 text-sky-300 border-sky-500/30' },
      },
      intent: {
        primary: { button: 'bg-sky-600 hover:bg-sky-500 text-white' },
        secondary: { button: 'bg-zinc-700 hover:bg-zinc-600' },
        danger: { button: 'bg-rose-900/50 hover:bg-rose-800/60 text-rose-200' },
      },
    },
    defaultVariants: { active: false, tone: 'neutral', intent: 'secondary' },
  });

  const ui = uiFn({ active: props.active, backend: props.backend });
</script>

<template>
  <article :class="ui.card()">
    <span :class="ui.avatar()">{{ initial }}</span>

    <div :class="ui.body()">
      <div :class="ui.head()">
        <span :class="ui.name()">{{ name }}</span>
        <span
          v-if="active"
          :class="ui.pill({ tone: 'active' })"
          title="The active profile — roles without an explicit binding fall back to this one"
          >active</span
        >
        <span
          :class="ui.pill({ tone: backendOk ? 'ok' : 'warn' })"
          :title="
            backendOk
              ? `${backendLabel} is installed and reachable — workers can run through this backend`
              : `${backendLabel} is not available on this machine — install it or pick a different profile`
          "
          >{{ backendLabel }}</span
        >
        <span
          v-if="accountLabel !== 'Default sign-in'"
          :class="ui.pill({ tone: 'neutral' })"
          :title="`Worker runs as this account: ${accountLabel}`"
          >{{ accountLabel }}</span
        >
        <span
          v-if="offline"
          :class="ui.pill({ tone: 'warn' })"
          title="This backend's CLI isn't reachable from the extension, so this is the offline sample roster. Allow claude/opencode to see every live model."
          >offline list</span
        >
        <span :class="ui.actions()">
          <button
            v-if="!active"
            :class="ui.button({ intent: 'primary' })"
            @click="$emit('setActive')"
          >
            Set active
          </button>
          <button
            :class="ui.button({ intent: 'secondary' })"
            @click="$emit('edit')"
          >
            Edit
          </button>
          <button
            :class="ui.button({ intent: 'danger' })"
            @click="$emit('delete')"
          >
            Delete
          </button>
        </span>
      </div>

      <div :class="ui.meta()">
        {{ modelCount }} model{{ modelCount === 1 ? '' : 's' }} · available to the triage, task and
        validate roles below.
      </div>
    </div>
  </article>
</template>