<script setup lang="ts">
  import { tv } from 'tailwind-variants';
  import { STATUS_PILL } from '../status-palette';
  import { BTN, PROSE_MEASURE } from '../hierarchy';
  /**
   * ONE ACCOUNT this machine can run workers as, and the one direct action on it: use it.
   *
   * Purely presentational — every decision (which accounts exist, which is already in use, which is
   * the default for unbound roles) is made in `accountGroups` and arrives as an `AccountRow`. There
   * is nothing here to type and no backend to declare: the row already IS a (CLI, account) pair, so
   * "Use this account" is the whole of creating a profile.
   */
  import { computed } from 'vue';
  import type { AccountRow } from '../useBoard';
  import { BUSY_TITLE, controlKey, isBusy } from '../in-flight';

  const props = defineProps<{
    row: AccountRow;
    backendLabel: string;
    backendOk: boolean;
    /** The CLI's place in the registry, which picks its avatar tint. */
    tint: number;
  }>();

  defineEmits<{
    use: [];
    setActive: [];
    remove: [];
    deleteAccount: [];
    signIn: [];
    setEnabled: [enabled: boolean];
  }>();

  const initial = computed(() =>
    (props.row.account.label.trim().charAt(0) || '?').toUpperCase(),
  );

  /**
   * THE SAME SUBJECT THE PARENT SENDS. `ProfilesTab` turns each emit into an intent naming this row
   * — the account id for `useAccount`, the profile's stored name (falling back to the account id)
   * for the two profile writes — so the keys are built from exactly those values here. A row keyed
   * on anything else would leave the pressed button live and grey a different account's.
   */
  const profileName = computed(
    () => props.row.profile?.name ?? props.row.account.id,
  );
  const useBusy = computed(() =>
    isBusy(controlKey('useAccount', props.row.account.id)),
  );
  const activeBusy = computed(() =>
    isBusy(controlKey('setActiveProfile', profileName.value)),
  );
  const removeBusy = computed(() =>
    isBusy(controlKey('deleteProfile', profileName.value)),
  );
  // Only an account the panel ADDED can be deleted: the CLI's own sign-in carries no config
  // directory of ours, and deleting it is the CLI's business, not this panel's.
  const deletable = computed(
    () => (props.row.account.configDir ?? '') !== '',
  );
  const deleteBusy = computed(() =>
    isBusy(controlKey('removeAccount', props.row.account.id)),
  );

  /**
   * THE ACCOUNT-WIDE OFF SWITCH LIVES HERE. Two switches, and they are not the same thing: a lane
   * card's `off` takes ONE ROW of ONE lane out, this takes the account out of everything at once —
   * user ruling, 2026-09-22: "we need to be able to switch off the whole profile, if needed, by a
   * toggle, at any given time, then it is just skipped to a further fallback."
   *
   * Neither is "Stop using": the profile, its lane steps and this row all stay exactly where they
   * are, so switching back on restores what was configured rather than asking for it again.
   */
  const enabledBusy = computed(() =>
    isBusy(controlKey('setProfileEnabled', profileName.value)),
  );

  /**
   * SIGNED OUT IS A THING THE ROW HAS TO SAY. The name and email on this row come from the
   * account's `.claude.json`, which is written at sign-in and survives a logout — so a logged-out
   * account looked exactly like a working one, and every worker and judge bound to it answered
   * `Not logged in · Please run /login` instead of doing the work (measured 2026-09-21). `auth` is
   * the CLI's own answer; `undefined` means it has not been asked yet, which is painted as nothing
   * at all rather than as a claim.
   */
  const signedOut = computed(() => props.row.account.auth === 'out');
  const authUnknown = computed(() => props.row.account.auth === 'unknown');
  const signInBusy = computed(() =>
    isBusy(controlKey('signInAccount', props.row.account.id)),
  );

  const uiFn = tv({
    slots: {
      card: 'flex gap-3 rounded-xl border p-3 transition-colors',
      avatar:
        'w-9 h-9 shrink-0 rounded-lg flex items-center justify-center text-sm font-bold select-none',
      body: 'min-w-0 flex-1 space-y-1.5',
      head: 'flex items-center gap-2 flex-wrap',
      name: 'text-sm font-semibold break-all',
      pill: 'inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium border whitespace-nowrap',
      actions: 'flex items-center gap-1.5 ml-auto',
      button:
        'rounded-md text-[11px] font-medium px-2 py-1 transition-colors disabled:opacity-40 disabled:cursor-progress',
      /** Full sentences, and the longest of them measured 154 characters on ONE line on the
       *  Profiles tab at 1280px before this cap. Same defect as the Right now panel's captions,
       *  found by the same sweep on 2026-09-23. */
      detail: `text-[11px] text-zinc-400 ${PROSE_MEASURE}`,
    },
    variants: {
      inUse: {
        true: { card: 'border-sky-500/40 bg-sky-500/5' },
        false: {
          card: 'border-zinc-800/70 bg-zinc-900/40 hover:border-zinc-700',
        },
      },
      // One tint per CLI, by its place in the registry.
      tint: {
        0: { avatar: 'bg-violet-500/15 text-violet-300 border border-violet-500/25' },
        1: { avatar: 'bg-sky-500/15 text-sky-300 border border-sky-500/25' },
        2: { avatar: 'bg-emerald-500/15 text-emerald-300 border border-emerald-500/25' },
        3: { avatar: 'bg-amber-500/15 text-amber-300 border border-amber-500/25' },
      },
      tone: {
        ok: { pill: STATUS_PILL.active },
        warn: { pill: STATUS_PILL.fault },
        neutral: { pill: STATUS_PILL.neutral },
        active: { pill: STATUS_PILL.active },
      },
      intent: {
        primary: { button: 'bg-sky-800 hover:bg-sky-700 text-white' },
        secondary: { button: 'bg-zinc-700 hover:bg-zinc-600' },
        /** OUTLINE, not a fill. "Delete account" and "Stop using" were solid-tinted chips
         *  sitting beside the safe action they undo, so the loudest control on an account row
         *  was the one nobody wants to press by accident. Red arrives on hover, not at rest. */
        /** OUTLINE, not a fill. "Delete account" and "Stop using" were solid rose chips sitting
         *  beside the safe action they undo, so the loudest control on an account row was the one
         *  nobody wants to press by accident. Red arrives on hover, not at rest. The trailing
         *  metrics put it back at this row's own denser scale. */
        danger: {
          button: `${BTN.destructive} rounded-md text-[11px] px-2 py-1`,
        },
      },
    },
    defaultVariants: { inUse: false, tone: 'neutral', intent: 'secondary' },
  });

  const ui = uiFn({
    inUse: props.row.inUse,
    tint: (props.tint % 4) as 0 | 1 | 2 | 3,
  });
</script>

<template>
  <article :class="ui.card()">
    <!-- Decoration: it is the first letter of the account name printed right beside it, and its
         colour is the CLI's. Hidden from readers so the account is announced once, not twice. -->
    <span
      :class="ui.avatar()"
      aria-hidden="true"
      :title="`The initial of “${row.account.label}”, tinted for the ${backendLabel}. The account name is beside it.`"
      >{{ initial }}</span
    >

    <div :class="ui.body()">
      <div :class="ui.head()">
        <span
          :class="ui.name()"
          :title="`Workers run as this account (${row.account.label}) through the ${backendLabel}`"
          >{{ row.account.label }}</span
        >
        <span
          :class="ui.pill({ tone: backendOk ? 'ok' : 'warn' })"
          :title="
            backendOk
              ? `${backendLabel} is installed and reachable — workers can run through it as this account`
              : `${backendLabel} is not reachable from the extension right now, so this account cannot run workers`
          "
          >{{ backendLabel }}</span
        >
        <span
          v-if="row.inUse"
          :class="ui.pill({ tone: 'ok' })"
          title="A worker profile is stored for this account — the roles below can be pointed at it"
          >in use</span
        >
        <span
          v-if="row.switchedOff"
          :class="ui.pill({ tone: 'warn' })"
          title="Switched off for everything: no lane runs on this account, and every lane step naming it is stepped over to the row below. Nothing is lost — switch it back on and the steps run again."
          >switched off</span
        >
        <span
          v-if="row.active"
          :class="ui.pill({ tone: 'active' })"
          title="Roles with no binding of their own run as this account"
          >default for unbound roles</span
        >
        <span
          v-if="signedOut"
          :class="ui.pill({ tone: 'warn' })"
          title="This account is signed out of its CLI. Workers and judges bound to it cannot run — they come back “Not logged in” — until it is signed in again. The name above is the account it was last signed in as."
          >signed out</span
        >
        <span
          v-if="authUnknown"
          :class="ui.pill({ tone: 'neutral' })"
          :title="`Whether this account is signed in could not be read${row.account.authWhy ? `: ${row.account.authWhy}` : ''}. It is not being called signed out — that would send you through a browser sign-in you may not need.`"
          >sign-in unknown</span
        >
        <span
          v-if="row.adopted"
          :class="ui.pill({ tone: 'neutral' })"
          :title="`Stored before profiles were bound to accounts, under the name “${row.profile?.name}”. It still loads and still runs as this account — its name is kept so the role bindings that point at it keep working.`"
          >kept from an older setup</span
        >

        <span :class="ui.actions()">
          <button
            v-if="signedOut"
            :class="ui.button({ intent: 'primary' })"
            :disabled="signInBusy"
            :aria-busy="signInBusy"
            :title="
              signInBusy
                ? BUSY_TITLE
                : `Sign this account back in: your browser opens and you approve it there, exactly as when it was added. Nothing else about the account changes — its config directory, its profile and its role bindings stay as they are.`
            "
            :aria-label="
              signInBusy
                ? 'Signing this account in — waiting for the browser'
                : 'Sign in'
            "
            @click="$emit('signIn')"
          >
            {{ signInBusy ? 'Signing in…' : 'Sign in' }}
          </button>
          <button
            v-if="!row.inUse"
            :class="ui.button({ intent: 'primary' })"
            :disabled="useBusy"
            :aria-busy="useBusy"
            :title="
              useBusy
                ? BUSY_TITLE
                : `Create a worker profile bound to this exact account (${row.account.label}) on the ${backendLabel}. Nothing to name — the model and effort are picked per lane on the Board.`
            "
            :aria-label="
              useBusy
                ? 'Setting this account up — waiting for the board'
                : 'Use this account'
            "
            @click="$emit('use')"
          >
            {{ useBusy ? 'Setting up…' : 'Use this account' }}
          </button>
          <button
            v-if="row.inUse && !row.active"
            :class="ui.button({ intent: 'primary' })"
            :disabled="activeBusy"
            :aria-busy="activeBusy"
            :title="
              activeBusy
                ? BUSY_TITLE
                : 'Make this the account that roles with no binding of their own run as'
            "
            :aria-label="
              activeBusy
                ? 'Making this the default — waiting for the board'
                : 'Make default'
            "
            @click="$emit('setActive')"
          >
            {{ activeBusy ? 'Making default…' : 'Make default' }}
          </button>
          <button
            v-if="row.inUse"
            :class="ui.button({ intent: 'secondary' })"
            :disabled="enabledBusy"
            :aria-busy="enabledBusy"
            :aria-pressed="!row.switchedOff"
            :title="
              enabledBusy
                ? BUSY_TITLE
                : row.switchedOff
                  ? `Switch ${row.account.label} back on. The lane steps naming it run again, in the positions they already have.`
                  : `Switch ${row.account.label} off everywhere at once. It stays configured: every lane step naming it is stepped over to the row below rather than going dead, and switching back on restores them.`
            "
            :aria-label="
              row.switchedOff
                ? `Switch ${row.account.label} back on for every lane`
                : `Switch ${row.account.label} off for every lane`
            "
            @click="$emit('setEnabled', row.switchedOff)"
          >
            {{ row.switchedOff ? 'Switch on' : 'Switch off' }}
          </button>
          <button
            v-if="row.inUse"
            :class="ui.button({ intent: 'danger' })"
            :disabled="removeBusy"
            :aria-busy="removeBusy"
            :title="
              removeBusy
                ? BUSY_TITLE
                : 'Stop using this account for workers. The account itself is untouched — it stays signed in to its CLI and can be used again with one click.'
            "
            :aria-label="
              removeBusy
                ? 'Dropping this account — waiting for the board'
                : 'Stop using'
            "
            @click="$emit('remove')"
          >
            {{ removeBusy ? 'Stopping…' : 'Stop using' }}
          </button>
          <button
            v-if="deletable"
            :class="ui.button({ intent: 'danger' })"
            :disabled="deleteBusy"
            :aria-busy="deleteBusy"
            :title="
              deleteBusy
                ? BUSY_TITLE
                : `Delete this account: its config directory (${row.account.configDir}) is removed, which signs it out on this machine. Asks first. Signing it back in means going through the browser again.`
            "
            :aria-label="
              deleteBusy
                ? 'Deleting this account — waiting for the board'
                : 'Delete account'
            "
            @click="$emit('deleteAccount')"
          >
            {{ deleteBusy ? 'Deleting…' : 'Delete account' }}
          </button>
        </span>
      </div>

      <div :class="ui.detail()">{{ row.account.detail }}</div>
    </div>
  </article>
</template>
