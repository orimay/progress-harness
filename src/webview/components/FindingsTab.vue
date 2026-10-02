<script setup lang="ts">
  import { tv } from 'tailwind-variants';
  import { computed, ref, watch } from 'vue';
  import type { BoardSnapshot, FindingMove, WebviewIntent } from '../../shared/protocol.ts';
  import { BTN, HEADING, PROSE_MEASURE, SURFACE } from '../hierarchy';
  import { boardReady, NOT_READ_TITLE } from '../boot';
  import { BUSY_TITLE, controlKey, isBusy } from '../in-flight';
  import { autoGrow } from '../textbox';
  import { decidedSince } from '../useBoard';
  import FindingCard from './FindingCard.vue';
  import SkeletonRows from './SkeletonRows.vue';

  /**
   * WHAT WORKERS FOUND OUTSIDE THEIR OWN TASK — parked with `{"page":"park"}` as a Claude message
   * that waits here until the user approves it into triage, holds it, or dismisses it. Held ones sit
   * in their own list until the user releases or decides them. The tab also holds the
   * two standing settings: autoaccept (skip this list) and the capture policy triage is shown.
   * Below, every finding decided since this webview last loaded stays, for audit — an approval
   * triage has not picked up yet can be taken back from there.
   *
   * Every write goes through the tracker's `findings` page (see `findings-intent.ts` in the host).
   */
  const props = defineProps<{ snapshot: BoardSnapshot; send: (i: WebviewIntent) => void }>();

  const findings = computed(() => (props.snapshot.findings ?? []).filter(f => !f.held));
  const held = computed(() => (props.snapshot.findings ?? []).filter(f => f.held));
  const decided = computed(() => decidedSince(props.snapshot));
  const settings = computed(() => props.snapshot.findingSettings);

  const onAct = (type: FindingMove, findingId: string) => props.send({ type, findingId });
  const onEdit = (findingId: string, text: string, note: string) =>
    props.send({ type: 'editFinding', findingId, text, note });

  const autoacceptBusy = computed(() => isBusy(controlKey('setFindingAutoaccept')));
  const policyBusy = computed(() => isBusy(controlKey('setFindingPolicy')));

  /**
   * THE POLICY BOX HOLDS THE USER'S DRAFT until they save it. A repaint carrying the saved policy
   * replaces the draft only while the box is not being edited, so a write from elsewhere never
   * wipes words half typed.
   */
  const draft = ref(settings.value?.policy ?? '');
  const policyRef = ref<HTMLTextAreaElement | null>(null);
  const saved = computed(() => settings.value?.policy ?? '');
  const dirty = computed(() => draft.value.trim() !== saved.value);
  watch(saved, (now, before) => {
    if (draft.value.trim() === before.trim()) draft.value = now;
  });
  // MEASURED ON MOUNT AND ON EVERY DRAFT CHANGE, not only on input: a saved policy longer than
  // two lines otherwise overflows the box until the user types. Not CSS `field-sizing: content` —
  // the oldest VS Code this extension supports (1.90, Chromium 122) predates it.
  watch([policyRef, draft], () => autoGrow(policyRef.value), { flush: 'post' });

  const savePolicy = () => {
    if (!dirty.value) return;
    props.send({ type: 'setFindingPolicy', policy: draft.value.trim() });
  };

  const ui = tv({
    slots: {
      empty: 'text-xs text-zinc-450 bg-zinc-900/40 border border-zinc-800/70 rounded-xl p-3',
      list: 'space-y-3',
      decided: 'space-y-2',
      settings: SURFACE.quiet,
      title: HEADING.group,
      row: 'flex items-start gap-2 cursor-pointer',
      box: 'mt-0.5 accent-sky-500 disabled:cursor-progress',
      label: 'text-[13px] text-zinc-200',
      hint: `block text-[11px] text-zinc-450 ${PROSE_MEASURE}`,
      policy: 'space-y-1.5',
      input:
        'w-full px-3 py-1.5 rounded-lg bg-zinc-950 border border-zinc-500 text-sm resize-none overflow-y-auto',
      policyFoot: 'flex items-center gap-2',
      save: `${BTN.secondary} disabled:opacity-40 disabled:cursor-default`,
    },
  })();
</script>

<template>
  <section
    :class="ui.settings()"
    aria-labelledby="finding-settings-title"
  >
    <h2
      id="finding-settings-title"
      :class="ui.title()"
    >
      How findings are handled
    </h2>
    <div
      v-if="!settings"
      :class="ui.hint()"
      :title="NOT_READ_TITLE"
    >
      Not read yet.
    </div>
    <template v-else>
      <label :class="ui.row()">
        <input
          type="checkbox"
          :class="ui.box()"
          :checked="settings.autoaccept"
          :disabled="autoacceptBusy"
          :aria-busy="autoacceptBusy"
          :title="autoacceptBusy ? BUSY_TITLE : 'Autoaccept findings'"
          @change="
            send({
              type: 'setFindingAutoaccept',
              on: ($event.target as HTMLInputElement).checked,
            })
          "
        />
        <span>
          <span :class="ui.label()">Autoaccept</span>
          <span :class="ui.hint()"
            >New findings skip this list and go straight to triage. Findings already waiting here
            still need your decision.</span
          >
        </span>
      </label>
      <div :class="ui.policy()">
        <label
          for="finding-policy"
          :class="ui.label()"
          >Capture policy</label
        >
        <span :class="ui.hint()"
          >Shown to triage for every finding, so it drops what you say to ignore — for example “fix
          bugs, ignore improvements”. Leave empty for none.</span
        >
        <textarea
          id="finding-policy"
          ref="policyRef"
          v-model="draft"
          :class="ui.input()"
          rows="2"
          style="min-height: 52px; max-height: 200px"
          placeholder="No policy set"
          title="Your standing instruction on which findings triage keeps and which it drops. Saved with the button below."
        />
        <div :class="ui.policyFoot()">
          <button
            type="button"
            :class="ui.save()"
            :disabled="!dirty || policyBusy"
            :aria-busy="policyBusy"
            :title="
              policyBusy
                ? BUSY_TITLE
                : dirty
                  ? draft.trim() === ''
                    ? 'Clear the capture policy'
                    : 'Save this capture policy'
                  : 'Nothing changed since the last save'
            "
            @click="savePolicy"
          >
            {{ policyBusy ? 'Saving…' : draft.trim() === '' && dirty ? 'Clear policy' : 'Save policy' }}
          </button>
        </div>
      </div>
    </template>
  </section>

  <!-- Not-read-yet is not the same as nothing-to-read; see the same split on the Answers tab. -->
  <template v-if="!boardReady">
    <SkeletonRows
      :count="2"
      label="Reading the findings waiting for you"
    />
  </template>
  <div
    v-else-if="findings.length === 0"
    :class="ui.empty()"
    title="No worker has parked anything outside its own task that waits on you. When one does, it appears here until you approve or dismiss it."
  >
    No findings waiting for you.
  </div>
  <div
    v-else
    :class="ui.list()"
  >
    <FindingCard
      v-for="f in findings"
      :key="f.id"
      :finding="f"
      @act="onAct"
      @edit="onEdit"
    />
  </div>

  <section
    v-if="held.length > 0"
    :class="ui.decided()"
    aria-labelledby="findings-held-title"
  >
    <h2
      id="findings-held-title"
      :class="ui.title()"
      title="Findings you put on hold: not sent to triage and not dropped. They stay here until you approve, release or dismiss them."
    >
      On hold
    </h2>
    <div :class="ui.list()">
      <FindingCard
        v-for="f in held"
        :key="f.id"
        :finding="f"
        @act="onAct"
      @edit="onEdit"
      />
    </div>
  </section>

  <section
    v-if="decided.length > 0"
    :class="ui.decided()"
    aria-labelledby="findings-decided-title"
  >
    <h2
      id="findings-decided-title"
      :class="ui.title()"
      title="Every finding approved or dismissed since this window was last reloaded, newest first. Kept for your record; reloading clears it."
    >
      Decided since this window opened
    </h2>
    <div :class="ui.list()">
      <FindingCard
        v-for="f in decided"
        :key="f.id"
        :finding="f"
        @act="onAct"
      @edit="onEdit"
      />
    </div>
  </section>
</template>
