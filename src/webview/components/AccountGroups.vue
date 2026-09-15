<script setup lang="ts">
  import { tv } from 'tailwind-variants';
  /**
   * THE PROFILES SURFACE: one group per CLI DETECTED on this machine, and inside each group one row
   * per account that CLI has signed in.
   *
   * There is deliberately no "add a tool/backend" control anywhere in here. The CLIs are already
   * discovered (`resolveExecutable`) and so are their accounts (`enumerateAccounts`), so making the
   * user declare either was asking them to re-type what the machine already knows. A group that is
   * missing means that CLI is not installed — which is the honest rendering, and the reason this
   * component never invents a row for a tool it was not handed.
   *
   * The two CLIs are not symmetric and this does not pretend otherwise: claude reports a real user
   * identity per account, opencode reports none, so opencode has exactly one row whose own words
   * say that its auth holds providers rather than a user.
   */
  import { computed } from 'vue';
  import type { BoardSnapshot } from '../../shared/protocol.ts';
  import { accountGroups } from '../useBoard';
  import AccountRow from './AccountRow.vue';

  const props = defineProps<{ dev: BoardSnapshot['dev'] | undefined }>();

  defineEmits<{ use: [accountId: string]; setActive: [name: string]; remove: [name: string] }>();

  const groups = computed(() => accountGroups(props.dev));

  const backendOk = (backend: string) =>
    backend === 'claude' || (props.dev?.opencodeAvailable ?? false);

  const uiFn = tv({
    slots: {
      wrap: 'space-y-3',
      group: 'space-y-2',
      head: 'flex items-center gap-2 flex-wrap',
      title: 'text-xs font-semibold text-zinc-300',
      pill: 'inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium border whitespace-nowrap bg-zinc-500/10 text-zinc-400 border-zinc-500/30',
      rows: 'space-y-2',
      empty: 'text-xs text-zinc-500 bg-zinc-900/40 border border-zinc-800/70 rounded-xl p-3',
    },
  });

  const ui = uiFn();
</script>

<template>
  <div :class="ui.wrap()">
    <div
      v-if="!groups.length"
      :class="ui.empty()"
    >
      No agent CLI was found on this machine, so there is no account to run workers as. Install
      Claude Code or opencode and sign in with it — this panel then lists its accounts by itself;
      there is nothing to add here by hand.
    </div>

    <section
      v-for="g in groups"
      :key="g.backend"
      :class="ui.group()"
    >
      <div :class="ui.head()">
        <span
          :class="ui.title()"
          :title="`${g.label} is installed on this machine — the accounts below are the ones it is signed in as`"
          >{{ g.label }}</span
        >
        <span
          :class="ui.pill()"
          :title="`Found on this machine by looking it up, not configured by you — that is why there is no control here to add a tool`"
          >detected</span
        >
        <span
          :class="ui.pill()"
          :title="`${g.label} reports ${g.rows.length} signed-in account${g.rows.length === 1 ? '' : 's'}. Each one below can run workers.`"
          >{{ g.rows.length }} account{{ g.rows.length === 1 ? '' : 's' }}</span
        >
      </div>

      <div :class="ui.rows()">
        <AccountRow
          v-for="row in g.rows"
          :key="row.account.id"
          :row="row"
          :backend-label="g.label"
          :backend-ok="backendOk(g.backend)"
          @use="$emit('use', row.account.id)"
          @set-active="$emit('setActive', row.profile?.name ?? row.account.id)"
          @remove="$emit('remove', row.profile?.name ?? row.account.id)"
        />
      </div>
    </section>
  </div>
</template>
