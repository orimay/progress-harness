<script setup lang="ts">
  /**
   * SIGNED-OUT ACCOUNTS, ON EVERY TAB. A signed-out account stops every lane bound to it, and a log
   * line or a pill on the Profiles tab went unseen while nothing ran for hours (2026-11-16). This
   * sits above every tab once per sign-out: Dismiss hides it until that account signs in and out again.
   */
  import { computed, reactive, watchEffect } from 'vue';
  import type { BoardSnapshot } from '../../shared/protocol';
  import { BTN } from '../hierarchy';
  import { BUSY_TITLE, controlKey, isBusy } from '../in-flight';
  import { STATUS_PILL } from '../status-palette';

  const props = defineProps<{
    dev: BoardSnapshot['dev'] | undefined;
    send: (msg: { type: 'signInAccount'; accountId: string }) => void;
  }>();

  const dismissed = reactive(new Set<string>());
  const signedOut = computed(() => (props.dev?.accounts ?? []).filter(a => a.auth === 'out'));
  const out = computed(() => signedOut.value.filter(a => !dismissed.has(a.id)));
  // Signed back in: the next sign-out alerts again.
  watchEffect(() => {
    for (const id of dismissed) if (!signedOut.value.some(a => a.id === id)) dismissed.delete(id);
  });
</script>

<template>
  <div
    v-if="out.length"
    role="alert"
    data-signed-out-alert
    :class="`mx-3 my-2 flex flex-col gap-1 rounded-md border px-3 py-2 text-[12px] ${STATUS_PILL.fault}`"
  >
    <div
      v-for="a in out"
      :key="a.id"
      class="flex flex-wrap items-center gap-2"
    >
      <span class="font-semibold">Signed out:</span>
      <span>{{ a.label }} ({{ a.backend }}). Lanes bound to it cannot run until it is signed in.</span>
      <button
        :class="`${BTN.primary} ml-auto rounded-md px-2 py-1 text-[11px]`"
        :disabled="isBusy(controlKey('signInAccount', a.id))"
        :aria-busy="isBusy(controlKey('signInAccount', a.id))"
        :title="isBusy(controlKey('signInAccount', a.id)) ? BUSY_TITLE : 'Opens your browser to sign this account back in.'"
        @click="send({ type: 'signInAccount', accountId: a.id })"
      >
        {{ isBusy(controlKey('signInAccount', a.id)) ? 'Signing in…' : 'Sign in' }}
      </button>
      <button
        :class="`${BTN.secondary} rounded-md px-2 py-1 text-[11px]`"
        aria-label="Dismiss — hide this alert until the account signs out again"
        title="Hides this alert until the account signs out again."
        @click="dismissed.add(a.id)"
      >
        Dismiss
      </button>
    </div>
  </div>
</template>
