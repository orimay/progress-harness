<script setup lang="ts">
  import { tv } from 'tailwind-variants';
  /**
   * THE PROFILES SURFACE: one group per CLI DETECTED on this machine, and inside each group one row
   * per account that CLI has signed in.
   *
   * There is deliberately no "add a tool/backend" control anywhere in here. The CLIs are already
   * discovered (`resolveExecutable`) and so are their accounts (`AgentBackend.accounts`), so making the
   * user declare either was asking them to re-type what the machine already knows. A group that is
   * missing means that CLI is not installed — which is the honest rendering, and the reason this
   * component never invents a row for a tool it was not handed.
   *
   * The CLIs are not symmetric and this does not pretend otherwise: one may report a real user per
   * account, another none at all, and then its single row says so in its own words.
   */
  import { computed } from 'vue';
  import type { BoardSnapshot } from '../../shared/protocol.ts';
  import { NOT_READ_TITLE, settingsReady } from '../boot';
  import { BUSY_TITLE, controlKey, isBusy } from '../in-flight';
  import { accountGroups } from '../useBoard';
  import AccountRow from './AccountRow.vue';

  const props = defineProps<{ dev: BoardSnapshot['dev'] | undefined }>();

  defineEmits<{
    use: [accountId: string];
    setActive: [name: string];
    remove: [name: string];
    addAccount: [backend: string];
    deleteAccount: [accountId: string];
    signIn: [accountId: string];
    setEnabled: [{ name: string; enabled: boolean }];
  }>();

  /** Making the account directory and opening its terminal is a host round-trip, so the button
   *  disables itself while its own write is in flight rather than making a second directory. */
  const addBusy = (backend: string) => isBusy(controlKey('addAccount', backend));

  const groups = computed(() => accountGroups(props.dev));

  const backendOf = (backend: string) => props.dev?.backends.find(b => b.id === backend);

  const uiFn = tv({
    slots: {
      wrap: 'space-y-3',
      group: 'space-y-2',
      head: 'flex items-center gap-2 flex-wrap',
      title: 'text-xs font-semibold text-zinc-300',
      pill: 'inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium border whitespace-nowrap bg-zinc-500/10 text-zinc-400 border-zinc-500/30',
      rows: 'space-y-2',
      empty:
        'text-xs text-zinc-400 bg-zinc-900/40 border border-zinc-800/70 rounded-xl p-3',
      add: 'ml-auto rounded-lg text-[11px] font-medium px-2.5 py-1 transition-colors bg-zinc-800/80 hover:bg-zinc-700 text-zinc-300 disabled:opacity-40 disabled:cursor-progress',
    },
  });

  const ui = uiFn();
</script>

<template>
  <div :class="ui.wrap()">
    <!-- "None found" is a conclusion, and it needs a read behind it: before the first snapshot
         this panel has no `dev` block at all, and saying no CLI is installed would be a guess. -->
    <div
      v-if="!settingsReady"
      :class="ui.empty()"
      :title="NOT_READ_TITLE"
    >
      Reading the accounts on this machine…
    </div>
    <div
      v-else-if="!groups.length"
      :class="ui.empty()"
    >
      No agent CLI was found on this machine, so there is no account to run
      workers as. Install {{ (dev?.backends ?? []).map(b => b.label).join(' or ') }} and sign in with it — this
      panel then lists its accounts by itself; there is nothing to add here by
      hand.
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
        <!-- A second account of a CLI is a second config directory. This makes that directory
             and runs the CLI's own sign-in for it, which opens the browser; the approval happens
             there, as the user. -->
        <button
          v-if="backendOf(g.backend)?.addsAccounts"
          :class="ui.add()"
          :disabled="addBusy(g.backend)"
          :aria-busy="addBusy(g.backend)"
          :title="
            addBusy(g.backend)
              ? BUSY_TITLE
              : `Add another ${g.label} account: name it, and your browser opens to sign that account in. It then appears in this list with its own email, and workers bound to it run with its own config directory.`
          "
          :aria-label="
            addBusy(g.backend)
              ? `Adding a ${g.label} account — waiting for the board`
              : `Add a ${g.label} account`
          "
          @click="$emit('addAccount', g.backend)"
        >
          {{ addBusy(g.backend) ? 'Adding…' : 'Add an account' }}
        </button>
      </div>

      <div :class="ui.rows()">
        <AccountRow
          v-for="row in g.rows"
          :key="row.account.id"
          :row="row"
          :backend-label="g.label"
          :backend-ok="backendOf(g.backend)?.path != null"
          :tint="Math.max(0, dev?.backends.findIndex(b => b.id === g.backend) ?? 0)"
          @use="$emit('use', row.account.id)"
          @set-active="$emit('setActive', row.profile?.name ?? row.account.id)"
          @remove="$emit('remove', row.profile?.name ?? row.account.id)"
          @delete-account="$emit('deleteAccount', row.account.id)"
          @sign-in="$emit('signIn', row.account.id)"
          @set-enabled="
            (enabled: boolean) =>
              $emit('setEnabled', {
                name: row.profile?.name ?? row.account.id,
                enabled,
              })
          "
        />
      </div>
    </section>
  </div>
</template>
