<script setup lang="ts">
  import { computed, reactive, ref } from 'vue';
  import { tv } from 'tailwind-variants';
  import type { BoardSnapshot, Profile, WebviewIntent } from '../../shared/protocol.ts';
  import ProfileEditor from './ProfileEditor.vue';
  import ProfileList from './ProfileList.vue';
  import RoleBindings from './RoleBindings.vue';

  const props = defineProps<{ snapshot: BoardSnapshot; send: (i: WebviewIntent) => void }>();

  const dev = computed(() => props.snapshot.dev);
  const activeProfile = computed(() => dev.value?.activeProfile ?? '');

  const editingName = ref<null | string>(null);
  const adding = ref(false);
  const draft = reactive<Profile>({ name: '', backend: 'claude', claudeProfile: '', models: [] });

  const startNew = () => {
    editingName.value = null;
    adding.value = false;
    draft.name = '';
    draft.backend = 'claude';
    draft.claudeProfile = '';
    draft.models = [];
  };

  const startEdit = (p: Profile) => {
    adding.value = false;
    editingName.value = p.name;
    draft.name = p.name;
    draft.backend = p.backend;
    draft.claudeProfile = p.claudeProfile ?? '';
    draft.models = [];
  };

  const saveProfile = () => {
    const name = draft.name.trim();
    if (!name) return;
    props.send({
      type: 'upsertProfile',
      profile: {
        name,
        backend: draft.backend,
        claudeProfile: draft.backend === 'claude' ? (draft.claudeProfile ?? '') : undefined,
        models: [],
      },
    });
    startNew();
  };

  const showForm = computed(() => adding.value || editingName.value !== null);

  const uiFn = tv({
    slots: {
      library: 'rounded-xl border border-zinc-800/70 bg-zinc-900/40 p-3 space-y-3',
      head: 'flex items-center justify-between gap-2 flex-wrap',
      title: 'text-xs font-semibold text-zinc-400 uppercase tracking-wide',
      pill: 'inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium border whitespace-nowrap',
      muted: 'text-[11px] text-zinc-600',
      addBar:
        'w-full flex items-center justify-center gap-1.5 rounded-lg border border-dashed border-zinc-700 hover:border-zinc-600 hover:bg-zinc-800/40 text-[13px] text-zinc-400 hover:text-zinc-200 px-3 py-3 transition-colors cursor-pointer',
    },
    variants: {
      tone: {
        active: { pill: 'bg-sky-500/10 text-sky-300 border-sky-500/30' },
      },
    },
  });

  const ui = uiFn();
</script>

<template>
  <RoleBindings
    :dev="dev"
    :send="send"
  />

  <section :class="ui.library()">
    <div :class="ui.head()">
      <span :class="ui.title()">Profiles</span>
      <span
        v-if="activeProfile"
        :class="ui.pill({ tone: 'active' })"
        :title="`Workers default to ${activeProfile}; roles with their own binding use that profile instead`"
        >active · {{ activeProfile }}</span
      >
      <span
        v-else
        :class="ui.muted()"
      >no active profile</span>
    </div>

    <button
      v-if="!showForm"
      :class="ui.addBar()"
      @click="adding = true"
    >
      + Add a profile — pick a CLI &amp; account, then bind it to the roles above
    </button>

    <ProfileEditor
      v-else
      :draft="draft"
      :edit-name="editingName"
      :accounts="dev?.claudeAccounts ?? []"
      @save="saveProfile"
      @cancel="startNew"
      @refresh="send({ type: 'refreshAccounts' })"
    />

    <ProfileList
      :dev="dev"
      @set-active="(name: string) => send({ type: 'setActiveProfile', name })"
      @edit="startEdit"
      @delete="(name: string) => send({ type: 'deleteProfile', name })"
    />
  </section>
</template>