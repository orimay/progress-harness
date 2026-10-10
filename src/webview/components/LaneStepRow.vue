<script setup lang="ts">
  import { tv } from 'tailwind-variants';
  import { STATUS_PILL } from '../status-palette';
  import { computed } from 'vue';
  import type { BoardSnapshot, LaneRole, LaneStep, ModelInfo, Profile } from '../../shared/protocol.ts';
  import { BUSY_TITLE, controlKey, isBusy } from '../in-flight';
  import {
    backendLabel,
    profileLabel,
    profileSelectLabel,
    profileSelectTitle,
    stepStanding,
  } from '../useBoard';
  import HSelect from './HSelect.vue';
  import ModelEffortPicker from './ModelEffortPicker.vue';

  const props = defineProps<{
    dev: BoardSnapshot['dev'] | undefined;
    role: LaneRole;
    /** Which lane this row belongs to, in the words the screen uses ("task worker"). */
    lane: string;
    index: number;
    /** The stored step, or null for the row being filled in at the bottom of the chain. */
    step: LaneStep | null;
    /** The account picked in the card but not yet stored — a draft row, or a stored row whose
     *  account was just changed and whose model is therefore being asked again. */
    draftProfile: string;
    profiles: Profile[];
    models: ModelInfo[];
    /** `progressHarness.disabledProfiles` — the accounts switched off right now. */
    switchedOff: string[];
    /** The first row this lane could run, as far as the board can see. */
    running: number | undefined;
    /** How many stored rows the lane has — the bound on what ↓ can reach. */
    count: number;
    offline: boolean;
  }>();

  const emit = defineEmits<{
    profile: [name: string];
    model: [model: string];
    effort: [{ model: string; effort: string }];
    off: [off: boolean];
    /** Switch this account back on for every lane (`setProfileEnabled`). */
    account: [name: string];
    move: [to: number];
    remove: [];
  }>();

  const profileName = computed(() => props.draftProfile || (props.step?.profile ?? ''));

  /** An account is picked but no model is, so this row is not stored yet and the lane cannot run
   *  it — user ruling, 2026-09-24: "Must be no preselected model on account, user must always pick
   *  manually, then it is saved." The row says so rather than looking like a step that exists. */
  const needsModel = computed(() => !!profileName.value && !storedModel.value);
  const storedModel = computed(() =>
    props.draftProfile && props.draftProfile !== props.step?.profile ? '' : (props.step?.model ?? ''),
  );

  const accountOff = computed(
    () => !!profileName.value && props.switchedOff.includes(profileName.value),
  );

  /** THE BUTTONS AGREE WITH THE PILL. A row on a switched-off account says it is off without its
   *  own `off` being set, and keying the pair off `step.off` alone left Off live and On dead under
   *  a pill saying "account switched off" (msg:xwq7t2fr7bzyx3ki081u). Off then marks the state,
   *  and On switches the account back on — the one thing that makes this row run again. */
  const rowOff = computed(() => !!props.step?.off || accountOff.value);
  const accountBusy = computed(() => isBusy(controlKey('setProfileEnabled', profileName.value)));

  const standing = computed(() =>
    stepStanding({
      index: props.index,
      running: props.running,
      off: !!props.step?.off,
      accountOff: accountOff.value,
    }),
  );

  const profileOptions = computed(() =>
    // A profile IS an account, so the option reads as the account it runs as — never the stored
    // key, which is derived and means nothing to the user. Every stored account is offered,
    // switched off or not — user ruling, 2026-09-24: "i should be able to select disabled profile.
    // It will just cause fallbacks."
    props.profiles.map(p => ({
      value: p.name,
      label: profileLabel(p),
      detail: props.switchedOff.includes(p.name)
        ? `${backendLabel(props.dev, p.backend)} — switched off, so this lane runs its fallback`
        : backendLabel(props.dev, p.backend),
    })),
  );

  /**
   * ONE KEY PER ROW. The three controls here — account, model, effort — write the same step, and
   * the later two are sent WITH the account read off this row, so while one is unanswered the
   * others would be sending back a half the host has already been told to replace. The row saves as
   * one thing, so it waits as one thing — and only this row: its neighbours are separate writes and
   * stay clickable, which is the whole reason the chain is a list of rows.
   */
  const busy = computed(() => isBusy(controlKey('setLaneStep', `${props.role}:${props.index}`)));
  const moving = computed(() => isBusy(controlKey('moveLaneStep', `${props.role}:${props.index}`)));
  const removing = computed(() =>
    isBusy(controlKey('removeLaneStep', `${props.role}:${props.index}`)),
  );
  const held = computed(() => busy.value || moving.value || removing.value);

  const uiFn = tv({
    slots: {
      row: 'rounded-lg border border-zinc-800 bg-zinc-900/40 p-2 space-y-1.5',
      head: 'flex items-center gap-2 flex-wrap',
      rank: 'text-[11px] font-mono text-zinc-450 w-6 shrink-0',
      controls: 'space-y-1.5',
      controlRow: 'flex items-center gap-2 min-w-0',
      caption: 'text-[11px] font-medium text-zinc-400 w-12 shrink-0',
      pill: 'inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium border whitespace-nowrap shrink-0',
      tools: 'ml-auto flex items-center gap-1 shrink-0',
      tool: 'px-1.5 py-0.5 rounded-md border border-zinc-700 bg-zinc-800 text-[11px] text-zinc-300 hover:bg-zinc-700 disabled:opacity-40 disabled:cursor-not-allowed aria-pressed:bg-zinc-600 aria-pressed:text-zinc-100 aria-pressed:border-zinc-500 aria-pressed:disabled:opacity-100 aria-pressed:disabled:cursor-default',
    },
    variants: {
      tone: {
        warn: { pill: STATUS_PILL.fault },
        saving: { pill: 'bg-sky-500/10 text-sky-300 border-sky-500/30' },
        off: { pill: STATUS_PILL.disabled },
        runs: { pill: STATUS_PILL.active },
        standby: { pill: 'bg-zinc-500/10 text-zinc-300 border-zinc-600' },
      },
    },
  });

  const ui = uiFn();
</script>

<template>
  <div :class="ui.row()">
    <div :class="ui.head()">
      <span :class="ui.rank()">#{{ index + 1 }}</span>
      <span
        v-if="step"
        :class="ui.pill({ tone: standing.tone })"
        :title="standing.title"
        >{{ standing.label }}</span
      >
      <span
        v-if="needsModel"
        :class="ui.pill({ tone: 'warn' })"
        title="This row has an account but no model, so it is not saved and the lane cannot run it. Pick a model and the row is stored."
      >
        pick a model — this row is not saved
      </span>
      <span
        v-if="offline && profileName"
        :class="ui.pill({ tone: 'warn' })"
        title="The CLI for this account's backend is unreachable — the model list below is the last one it gave, or empty if it never answered."
      >
        CLI unreachable
      </span>
      <!-- The visible half of the wait. The controls below go quiet at the same moment, and without
           this the row would simply stop responding with nothing saying why. -->
      <span
        v-if="held"
        :class="ui.pill({ tone: 'saving' })"
        :title="BUSY_TITLE"
        >saving…</span
      >
      <div
        v-if="step"
        :class="ui.tools()"
      >
        <button
          :class="ui.tool()"
          :aria-busy="held"
          :disabled="held || rowOff"
          :aria-label="`Switch row ${index + 1} of the ${lane} chain off`"
          :aria-pressed="rowOff"
          title="Switch this row off. It stays in the chain, in this position, and the lane steps over it."
          @click="emit('off', true)"
        >
          off
        </button>
        <button
          v-if="step.off || !accountOff"
          :class="ui.tool()"
          :aria-busy="held"
          :disabled="held || !rowOff"
          :aria-label="`Switch row ${index + 1} of the ${lane} chain back on`"
          :aria-pressed="!rowOff"
          title="Switch this row back on, in the position it already has."
          @click="emit('off', false)"
        >
          on
        </button>
        <button
          v-else
          :class="ui.tool()"
          :aria-busy="accountBusy"
          :disabled="held || accountBusy"
          :aria-label="`Switch row ${index + 1} of the ${lane} chain back on, by switching its account on`"
          :aria-pressed="false"
          title="Switch this row's account back on. It is switched off for every lane, so this turns it on for every lane, and each step naming it runs again."
          @click="emit('account', profileName)"
        >
          on
        </button>
        <button
          :class="ui.tool()"
          :aria-busy="held"
          :disabled="held || index === 0"
          :aria-label="`Move row ${index + 1} of the ${lane} chain up`"
          title="Move this row up — the lane tries the rows in the order they are listed."
          @click="emit('move', index - 1)"
        >
          ↑
        </button>
        <button
          :class="ui.tool()"
          :aria-busy="held"
          :disabled="held || index >= count - 1"
          :aria-label="`Move row ${index + 1} of the ${lane} chain down`"
          title="Move this row down — the lane tries the rows in the order they are listed."
          @click="emit('move', index + 1)"
        >
          ↓
        </button>
        <button
          :class="ui.tool()"
          :aria-busy="held"
          :disabled="held"
          :aria-label="`Remove row ${index + 1} from the ${lane} chain`"
          title="Remove this row from the chain. To keep it and stop it running, switch it off instead."
          @click="emit('remove')"
        >
          ✕
        </button>
      </div>
    </div>
    <div
      :class="ui.controls()"
      :aria-busy="held"
    >
      <div :class="ui.controlRow()">
        <span
          :class="ui.caption()"
          title="Which account/CLI profile this row runs as."
          >Account</span
        >
        <HSelect
          width="grow"
          :value="profileName"
          :options="profileOptions"
          :disabled="held"
          :aria-busy="held"
          :aria-label="profileSelectLabel(lane)"
          :title="held ? BUSY_TITLE : profileSelectTitle(lane)"
          @change="(name: string) => emit('profile', name)"
        />
      </div>
      <ModelEffortPicker
        :lane="lane"
        :models="models"
        :value="storedModel"
        :effort="step?.effort ?? null"
        :disabled="!profileName || held"
        :busy="held"
        @model="(model: string) => emit('model', model)"
        @effort="(eff: { model: string; effort: string }) => emit('effort', eff)"
      />
    </div>
  </div>
</template>
