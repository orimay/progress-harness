<script setup lang="ts">
  import { tv } from 'tailwind-variants';
  import { STATUS_PILL } from '../status-palette';
  import { BTN, HEADING, PROSE_MEASURE, SURFACE } from '../hierarchy';
  /**
   * The Profiles tab: who the workers run AS.
   *
   * It used to be tool-first — an "Add a profile" bar opened a form with a free-text name and a
   * backend dropdown, so the user was made to invent a slot and re-declare a CLI the extension had
   * already found. It is account-first now: the panel lists the detected CLIs and their signed-in
   * accounts, and the only action is "use this account". A profile IS a (CLI, account) pair; model
   * and effort are not part of it and are chosen per lane on the Board, right where the work starts.
   */
  import { computed } from 'vue';
  import type { BoardSnapshot, WebviewIntent } from '../../shared/protocol.ts';
  import { BUSY_TITLE, controlKey, isBusy } from '../in-flight';
  import { profileLabel } from '../useBoard';
  import AccountGroups from './AccountGroups.vue';
  import NotificationSettings from './NotificationSettings.vue';
  import RetryModelButton from './RetryModelButton.vue';
  import { offModels } from '../off-models';
  import RoleBindings from './RoleBindings.vue';

  const props = defineProps<{
    snapshot: BoardSnapshot;
    send: (i: WebviewIntent) => void;
  }>();

  const dev = computed(() => props.snapshot.dev);
  const activeProfile = computed(() => dev.value?.activeProfile ?? '');
  const activeLabel = computed(() =>
    profileLabel(dev.value?.profiles.find(p => p.name === activeProfile.value)),
  );

  /** Models off for lack of tokens — the same list the board shows, with the same Retry. */
  const off = computed(() => offModels(props.snapshot.lane.limits));

  /** Re-reading the CLIs is a disk walk on the host thread; a second press queues a second one. */
  const refreshBusy = computed(() => isBusy(controlKey('refreshAccounts')));

  const uiFn = tv({
    slots: {
      library: SURFACE.panel,
      head: 'flex items-center justify-between gap-2 flex-wrap',
      title: HEADING.panel,
      pill: 'inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium border whitespace-nowrap',
      muted: 'text-[11px] text-zinc-450',
      // Measured. Full-width in the editor tab this ran past 200 characters a line.
      helper: `text-[11px] text-zinc-450 ${PROSE_MEASURE}`,
      button: `${BTN.secondary} disabled:cursor-progress`,
      offRow: `text-[11px] text-zinc-400 ${PROSE_MEASURE}`,
    },
    variants: {
      tone: {
        active: { pill: STATUS_PILL.active },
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

  <section
    v-if="off.length"
    :class="ui.library()"
    aria-label="Models out of tokens"
  >
    <span
      :class="ui.title()"
      title="Lanes skip these until their return time. Retry one to use it again now."
      >Out of tokens</span
    >
    <ul>
      <li
        v-for="m in off"
        :key="`${m.profile}:${m.id}`"
        :class="ui.offRow()"
      >
        <span class="font-mono text-zinc-300">{{ m.profile }}</span>
        ·
        <span class="font-mono text-zinc-300">{{ m.model }}</span>
        ·
        <span v-if="m.gone">no longer offered by its CLI</span>
        <span v-else>back {{ m.clock }} ({{ m.at }})</span>
        <RetryModelButton
          :profile="m.profile"
          :model="m.id"
          @retry="send({ type: 'retryModel', profile: m.profile, ...(m.id ? { model: m.id } : {}) })"
        />
      </li>
    </ul>
  </section>

  <section :class="ui.library()">
    <div :class="ui.head()">
      <span
        :class="ui.title()"
        title="Every account this machine can run workers as, grouped by the CLI that has it signed in"
        >Accounts workers can run as</span
      >
      <span
        v-if="activeLabel"
        :class="ui.pill({ tone: 'active' })"
        :title="`Roles with no binding of their own run as ${activeLabel}`"
        >default · {{ activeLabel }}</span
      >
      <span
        v-else
        :class="ui.muted()"
        title="No account is picked yet, so roles with no binding of their own have nothing to run as"
        >no default account yet</span
      >
    </div>

    <AccountGroups
      :dev="dev"
      @use="(accountId: string) => send({ type: 'useAccount', accountId })"
      @set-active="(name: string) => send({ type: 'setActiveProfile', name })"
      @remove="(name: string) => send({ type: 'deleteProfile', name })"
      @add-account="(backend: string) => send({ type: 'addAccount', backend })"
      @delete-account="
        (accountId: string) => send({ type: 'removeAccount', accountId })
      "
      @sign-in="
        (accountId: string) => send({ type: 'signInAccount', accountId })
      "
      @set-enabled="
        (p: { name: string; enabled: boolean }) =>
          send({
            type: 'setProfileEnabled',
            profile: p.name,
            enabled: p.enabled,
          })
      "
    />

    <div :class="ui.head()">
      <span :class="ui.helper()">
        Accounts are discovered, never typed: the CLIs are looked up on this
        machine and each one's signed-in accounts are read from its own config.
        Sign in or out with the CLI itself and this list follows.
      </span>
      <button
        :class="ui.button()"
        :disabled="refreshBusy"
        :aria-busy="refreshBusy"
        :title="
          refreshBusy
            ? BUSY_TITLE
            : 'Re-read the installed CLIs and their signed-in accounts — use this right after signing in or out with one of them'
        "
        :aria-label="
          refreshBusy
            ? 'Re-reading the accounts — waiting for the board'
            : 'Re-check accounts'
        "
        @click="send({ type: 'refreshAccounts' })"
      >
        {{ refreshBusy ? 'Re-checking…' : 'Re-check accounts' }}
      </button>
    </div>
  </section>

  <NotificationSettings
    v-if="dev"
    :settings="dev.notifications"
    :send="send"
  />
</template>
