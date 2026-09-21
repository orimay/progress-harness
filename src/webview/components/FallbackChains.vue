<script setup lang="ts">
  /**
   * WHEN AN ACCOUNT CANNOT SERVE: who runs instead.
   *
   * There are two reasons a lane cannot serve, and one set of rules for both. It is out of budget —
   * a session cap is not a fault but a clock, and the host waits out the stated reset and returns
   * to the primary account by itself. Or its model cannot do what the work needs: reading an image,
   * above all (`opencode/big-pickle` reports no vision).
   *
   * THE RULE IS THE PERMISSION. USER RULING, 2026-09-22: "if we have a fallback, be that same or
   * different account, we don't need a confirmation, as we sort of give it when we set up the
   * fallbacks. But we need to be able to switch off the whole profile […] then it is just skipped
   * to a further fallback." So one switch per account, and it takes that account out of EVERY chain
   * at once rather than out of one rule. Every stand-in run is still announced in the activity log
   * (2026-09-21, no silent fallback); nothing here makes a substitution quiet.
   *
   * USER RULING, 2026-09-22: "each profile/model may have a corresponding fallback" and "those
   * fallbacks may have fallbacks of their own". Hence a row per MODEL (Claude and opencode share
   * no model ids, so a rule that crosses CLIs must say which model to run), and a chain drawn out
   * to its end rather than one hop — walked by `fallbackChain`, the same walk the host performs
   * when the cap actually bites, so what is drawn is what will happen.
   */
  import { tv } from 'tailwind-variants';
  import { HEADING, PROSE_MEASURE, SURFACE } from '../hierarchy';
  import { computed, ref } from 'vue';
  import type { BoardSnapshot, ModelInfo, Profile, WebviewIntent } from '../../shared/protocol.ts';
  import { boardReady, NOT_READ_TITLE } from '../boot';
  import { BUSY_TITLE, controlKey, isBusy } from '../in-flight';
  import {
    backendLabel,
    canSeeImages,
    fallbackChain,
    MAX_CHAIN_HOPS,
    modelChoicesFor,
    modelTitle,
    profileLabel,
  } from '../useBoard';
  import HSelect, { type HSelectOption } from './HSelect.vue';

  const props = defineProps<{
    dev: BoardSnapshot['dev'] | undefined;
    send: (i: WebviewIntent) => void;
  }>();

  const profiles = computed<Profile[]>(() => props.dev?.profiles ?? []);
  const fallbacks = computed(() => props.dev?.fallbacks ?? []);
  const off = computed(() => new Set(props.dev?.disabledProfiles ?? []));
  const observed = computed(() => props.dev?.observedIncapable ?? []);

  const label = (name: string) => profileLabel(profiles.value.find(p => p.name === name)) || name;

  /** A row the user opened by hand, per profile. Opening one sends nothing — the write happens when
   *  a stand-in is picked in it, and from then on the rule itself is what keeps the row on screen. */
  const opened = ref<Record<string, string[]>>({});

  /** Every model this ACCOUNT can run, whether a lane is bound to it today or not. A cap is a fact
   *  about the account, so an idle profile's models still have to be settable — which is why the
   *  roster here is the profile's own and not the current lane bindings. */
  const rosterFor = (p: Profile): ModelInfo[] => {
    const live = modelChoicesFor(props.dev, p.backend);
    if (p.models.length === 0) return live;
    return p.models.map(id => live.find(m => m.id === id) ?? { id });
  };

  /** The models with a row of their own: those already carrying a rule, those a lane binds right
   *  now, and those the user opened. Not the whole roster — opencode's live list runs to dozens of
   *  ids across providers, and a wall of rows per account is unreadable. The rest are one pick away
   *  in the picker under the rows. The wildcard row is last and covers everything with no rule. */
  const ROWS_FOR = (p: Profile): { model?: string; label: string; hint: string }[] => {
    const named = new Set<string>([
      ...fallbacks.value
        .filter(r => r.from === p.name && r.fromModel)
        .map(r => r.fromModel as string),
      ...(props.dev?.roles ?? [])
        .filter(r => r.profile === p.name && r.model)
        .map(r => r.model as string),
      ...(opened.value[p.name] ?? []),
    ]);
    const order = rosterFor(p).map(m => m.id);
    const ids = [
      ...order.filter(id => named.has(id)),
      ...[...named].filter(id => !order.includes(id)),
    ];
    return [
      ...ids.map(m => ({
        model: m,
        label: m,
        hint: `Used when ${label(p.name)} reports a cap while running ${m}`,
      })),
      {
        label: 'every other model',
        hint: `Used when ${label(p.name)} reports a cap on any model with no rule of its own`,
      },
    ];
  };

  const rows = computed(() => profiles.value.map(p => ({ profile: p, models: ROWS_FOR(p) })));

  /** The roster minus what is already on screen, for the picker that opens a new row. */
  const addOptions = (p: Profile): HSelectOption[] => {
    const shown = new Set(ROWS_FOR(p).map(m => m.model));
    return [
      {
        value: '',
        label: 'a model of its own…',
        detail: 'give one model of this account its own stand-in',
      },
      ...rosterFor(p)
        .filter(m => !shown.has(m.id))
        .map(m => ({ value: m.id, label: m.id, detail: modelTitle(m) })),
    ];
  };

  const openRow = (profile: string, model: string) => {
    if (!model) return;
    opened.value = { ...opened.value, [profile]: [...(opened.value[profile] ?? []), model] };
  };

  /** The row's own write, so one row waiting on the host leaves every other row live. */
  const ruleBusy = (from: string, model?: string) =>
    isBusy(controlKey('setFallbackRule', `${from}:${model ?? ''}`));
  const enabledBusy = (profile: string) => isBusy(controlKey('setProfileEnabled', profile));
  const forgetBusy = (profile: string, model: string) =>
    isBusy(controlKey('forgetIncapability', `${profile}:${model}`));

  /** What the host WATCHED this pair refuse, as opposed to what a roster claims about it. */
  const blindByEvidence = (profile: string, model?: string) =>
    !!model &&
    observed.value.some(
      o => o.profile === profile && o.model === model && o.capability === 'vision',
    );

  const ruleFor = (from: string, model?: string) =>
    fallbacks.value.find(r => r.from === from && r.fromModel === model);

  /** Where a lane may send work it cannot do itself: any account, INCLUDING its own — user ruling,
   *  2026-09-22, one model out of tokens and another on the same login not. A switched-off account
   *  is still offered but marked, because hiding it would leave the user hunting for an account
   *  they can see one card up. */
  const targetOptions = (p: Profile): HSelectOption[] => [
    {
      value: '',
      label: 'no stand-in',
      detail: 'the lanes wait out the cap, and blind work stays blocked',
    },
    ...profiles.value.map(x => ({
      value: x.name,
      label: x.name === p.name ? `${label(x.name)} · another model` : label(x.name),
      detail: off.value.has(x.name)
        ? `${backendLabel(x.backend)} · switched off, so it is skipped`
        : backendLabel(x.backend),
    })),
  ];

  const modelOptions = (to: string, crossCli: boolean): HSelectOption[] => {
    const target = profiles.value.find(x => x.name === to);
    const list: ModelInfo[] = target ? modelChoicesFor(props.dev, target.backend) : [];
    return [
      ...(crossCli
        ? []
        : [
            {
              value: '',
              label: 'same model',
              detail: 'keep the model the capped lane was running',
            },
          ]),
      ...list.map(m => ({ value: m.id, label: m.id, detail: modelTitle(m) })),
    ];
  };

  /** The rule as it will really be walked, hop by hop, including the refusal that stops it. */
  const chain = (p: Profile, model?: string) =>
    fallbackChain({
      profiles: profiles.value,
      fallbacks: fallbacks.value,
      disabledProfiles: [...off.value],
      canSee: (target, m) => canSeeImages(props.dev, target, m),
      from: p.name,
      fromModel: model,
    });

  const chainText = (p: Profile, model?: string) => {
    const hops = chain(p, model);
    if (!hops.length) return '';
    const names = [
      label(p.name),
      ...hops.map(h =>
        h.profile === '…' ? '…' : h.skipped ? `(${label(h.profile)})` : label(h.profile),
      ),
    ];
    return names.join(' → ');
  };

  const chainBlock = (p: Profile, model?: string) => chain(p, model).find(h => h.blocked)?.blocked;

  /** USER RULING, 2026-09-22: "If only non-capable models are set up, give a warning." Said here,
   *  where the chain is built, and not only at the moment a task finally needs eyes. */
  const chainBlind = (p: Profile, model?: string) => {
    const hops = chain(p, model).filter(h => !h.blocked && !h.skipped && h.profile !== '…');
    if (!hops.length) return false;
    if (model && canSeeImages(props.dev, p, model)) return false;
    return hops.every(h => h.sees === false);
  };

  /** A rule that crosses CLIs needs a model named, and the host refuses to guess one. Saying so
   *  here, while the picker is open, is the difference between a refusal and a lesson. */
  const crossCli = (p: Profile, to: string) => {
    const target = profiles.value.find(x => x.name === to);
    return !!target && target.backend !== p.backend;
  };

  const onTarget = (p: Profile, model: string | undefined, to: string) => {
    const keep = ruleFor(p.name, model);
    props.send({
      type: 'setFallbackRule',
      from: p.name,
      ...(model ? { fromModel: model } : {}),
      to,
      // Carry a model over only while it can still be the target's: a new target with a different
      // CLI cannot run the old id, and sending it would store a rule the host has to refuse.
      ...(to && keep?.toModel && !crossCli(p, to) ? { toModel: keep.toModel } : {}),
    });
  };

  /** Take the rule away AND close the row it lived in, so one gesture undoes the whole thing —
   *  otherwise an emptied row stays on screen looking like a rule that failed to save. */
  const onRemove = (p: Profile, model: string | undefined) => {
    props.send({
      type: 'setFallbackRule',
      from: p.name,
      ...(model ? { fromModel: model } : {}),
      to: '',
    });
    if (model)
      opened.value = {
        ...opened.value,
        [p.name]: (opened.value[p.name] ?? []).filter(m => m !== model),
      };
  };

  const onTargetModel = (p: Profile, model: string | undefined, toModel: string) => {
    const keep = ruleFor(p.name, model);
    if (!keep) return;
    props.send({
      type: 'setFallbackRule',
      from: p.name,
      ...(model ? { fromModel: model } : {}),
      to: keep.to,
      ...(toModel ? { toModel } : {}),
    });
  };

  const uiFn = tv({
    slots: {
      section: SURFACE.panel,
      head: 'flex items-center justify-between gap-2 flex-wrap',
      title: HEADING.panel,
      none: `text-xs text-zinc-400 ${PROSE_MEASURE}`,
      card: 'rounded-lg border border-zinc-800/60 bg-zinc-950/30 p-2.5 space-y-2',
      cardHead: 'flex items-center justify-between gap-2 flex-wrap',
      name: 'font-mono text-xs text-zinc-200',
      backend: 'text-[11px] text-zinc-400',
      consent:
        'px-2 py-0.5 rounded-full text-[11px] font-medium border transition-colors whitespace-nowrap',
      remove:
        'px-1.5 py-0.5 rounded text-[11px] text-zinc-400 border border-transparent hover:text-rose-300 hover:border-rose-500/30 transition-colors',
      warn: 'text-[11px] text-amber-300',
      forget:
        'px-1.5 py-0.5 rounded text-[11px] text-amber-300/80 border border-amber-500/30 hover:text-amber-200 transition-colors',
      row: 'flex items-center gap-2 flex-wrap',
      rowLabel: 'font-mono text-[11px] text-zinc-400 min-w-0 truncate',
      arrow: 'text-[11px] text-zinc-450',
      chain: 'text-[11px] text-zinc-400',
      chainNames: 'font-mono text-emerald-300',
      blocked: 'text-[11px] text-amber-300',
      footer: `text-[11px] text-zinc-450 ${PROSE_MEASURE}`,
      code: 'font-mono',
    },
    variants: {
      on: {
        true: { consent: 'bg-emerald-500/10 text-emerald-300 border-emerald-500/30' },
        false: { consent: 'bg-zinc-800/60 text-zinc-400 border-zinc-700 hover:text-zinc-300' },
      },
    },
  });

  const ui = uiFn();
</script>

<template>
  <section :class="ui.section()">
    <div :class="ui.head()">
      <span
        :class="ui.title()"
        title="Two things stop a lane: the account is out of budget, or its model cannot do what the work needs — reading an image, above all. These rules answer both, in the same order, and the walk stops at the first account that can serve."
        >When a lane cannot serve</span
      >
    </div>

    <div
      v-if="!boardReady"
      :class="ui.none()"
      :title="NOT_READ_TITLE"
    >
      Reading which accounts are in use…
    </div>
    <div
      v-else-if="profiles.length < 2"
      :class="ui.none()"
    >
      Standing in needs a second account — with one in use, a cap just means waiting out its reset.
      Add another below with “Use this account”.
    </div>

    <div
      v-for="r in rows"
      v-else
      :key="r.profile.name"
      :class="ui.card()"
    >
      <div :class="ui.cardHead()">
        <span :class="ui.name()">{{ label(r.profile.name) }}</span>
        <span :class="ui.backend()">{{ backendLabel(r.profile.backend) }}</span>
        <button
          :class="ui.consent({ on: !off.has(r.profile.name) })"
          :aria-pressed="!off.has(r.profile.name)"
          :disabled="enabledBusy(r.profile.name)"
          :aria-busy="enabledBusy(r.profile.name)"
          :title="
            enabledBusy(r.profile.name)
              ? BUSY_TITLE
              : off.has(r.profile.name)
                ? `${label(r.profile.name)} is switched off: no lane runs on it and every chain passing through it steps over it to the next hop. Switch on to put it back in use.`
                : `${label(r.profile.name)} is in use. Switch off to take it out of everything at once — its own lanes and every chain that passes through it, which steps over it rather than going dead.`
          "
          @click="
            send({
              type: 'setProfileEnabled',
              profile: r.profile.name,
              enabled: off.has(r.profile.name),
            })
          "
        >
          {{ off.has(r.profile.name) ? 'switched off' : 'in use' }}
        </button>
      </div>

      <div
        v-for="m in r.models"
        :key="m.model ?? '*'"
        :class="ui.row()"
      >
        <span
          :class="ui.rowLabel()"
          :title="m.hint"
          >{{ m.label }}</span
        >
        <span :class="ui.arrow()">→</span>
        <HSelect
          :value="ruleFor(r.profile.name, m.model)?.to ?? ''"
          :options="targetOptions(r.profile)"
          :aria-label="`Stand-in account for ${label(r.profile.name)} on ${m.label}`"
          :disabled="ruleBusy(r.profile.name, m.model)"
          :aria-busy="ruleBusy(r.profile.name, m.model)"
          :title="ruleBusy(r.profile.name, m.model) ? BUSY_TITLE : m.hint"
          size="sm"
          width="md"
          @change="(to: string) => onTarget(r.profile, m.model, to)"
        />
        <HSelect
          v-if="ruleFor(r.profile.name, m.model)?.to"
          :value="ruleFor(r.profile.name, m.model)?.toModel ?? ''"
          :options="
            modelOptions(
              ruleFor(r.profile.name, m.model)!.to,
              crossCli(r.profile, ruleFor(r.profile.name, m.model)!.to),
            )
          "
          :aria-label="`Model the stand-in account runs instead of ${m.label}`"
          :disabled="ruleBusy(r.profile.name, m.model)"
          :aria-busy="ruleBusy(r.profile.name, m.model)"
          :title="
            ruleBusy(r.profile.name, m.model)
              ? BUSY_TITLE
              : crossCli(r.profile, ruleFor(r.profile.name, m.model)!.to)
                ? 'The two accounts run different CLIs, which share no model ids — this rule needs a model named, and the host refuses to guess one.'
                : 'Which model the stand-in runs. “same model” keeps the one the capped lane was running.'
          "
          size="sm"
          width="md"
          @change="(toModel: string) => onTargetModel(r.profile, m.model, toModel)"
        />
        <span
          v-if="chainText(r.profile, m.model)"
          :class="ui.chain()"
        >
          <span :class="ui.chainNames()">{{ chainText(r.profile, m.model) }}</span>
        </span>
        <span
          v-if="chainBlock(r.profile, m.model)"
          :class="ui.blocked()"
          >stops here — {{ chainBlock(r.profile, m.model) }}</span
        >
        <span
          v-if="chainBlind(r.profile, m.model)"
          :class="ui.warn()"
          title="Every account this chain reaches reports no image input, so work that needs eyes has nowhere to go: the task is held until someone describes the attachment. Point one hop at a model that reads images to clear this."
          >no model in this chain can read images</span
        >
        <button
          v-if="blindByEvidence(r.profile.name, m.model)"
          :class="ui.forget()"
          :disabled="forgetBusy(r.profile.name, m.model!)"
          :aria-busy="forgetBusy(r.profile.name, m.model!)"
          :title="
            forgetBusy(r.profile.name, m.model!)
              ? BUSY_TITLE
              : `${m.label} said itself that it cannot read images, and the host has routed around it since. Forget that if the model has changed — it will be trusted again until it refuses once more.`
          "
          @click="
            send({
              type: 'forgetIncapability',
              profile: r.profile.name,
              model: m.model!,
              capability: 'vision',
            })
          "
        >
          said it cannot see · forget
        </button>
        <button
          v-if="ruleFor(r.profile.name, m.model)?.to"
          :class="ui.remove()"
          :disabled="ruleBusy(r.profile.name, m.model)"
          :aria-busy="ruleBusy(r.profile.name, m.model)"
          :aria-label="`Remove the stand-in rule for ${label(r.profile.name)} on ${m.label}`"
          :title="
            ruleBusy(r.profile.name, m.model)
              ? BUSY_TITLE
              : 'Remove this rule. The lane then waits out a cap on its own, and work it cannot see is held rather than moved.'
          "
          @click="onRemove(r.profile, m.model)"
        >
          ✕
        </button>
      </div>

      <div :class="ui.row()">
        <HSelect
          value=""
          :options="addOptions(r.profile)"
          :aria-label="`Give one model of ${label(r.profile.name)} its own stand-in`"
          title="Pick a model this account can run to give it a rule of its own. Nothing is saved until a stand-in is chosen in the row that opens."
          size="sm"
          width="md"
          @change="(m: string) => openRow(r.profile.name, m)"
        />
      </div>
    </div>

    <div :class="ui.footer()">
      A cap is held against the model that hit it, and against the whole account when the CLI named
      no model; the lanes go back on their own once the stated reset passes — no attempt counting,
      and nothing is asked of you. The rule above IS the permission: a stand-in needs no second
      confirmation, and a switched-off account is stepped over rather than stopping the chain.
      Chains are followed in order, up to {{ MAX_CHAIN_HOPS }} hops, past any hop that is capped,
      switched off, or unable to do what the work needs; every stand-in run says so in the activity
      log. Settings keys: <span :class="ui.code()">progressHarness.fallbacks</span>,
      <span :class="ui.code()">progressHarness.disabledProfiles</span> and
      <span :class="ui.code()">progressHarness.observedIncapable</span>.
    </div>
  </section>
</template>
