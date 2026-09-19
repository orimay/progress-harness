<script setup lang="ts">
  import { tv } from 'tailwind-variants';
  import { computed } from 'vue';
  import type {
    BoardSnapshot,
    EffortLevel,
    ProfileBackend,
    WebviewIntent,
    WorkerRole,
  } from '../../shared/protocol.ts';
  import { boardReady, NOT_READ_TITLE } from '../boot';
  import { BUSY_TITLE, controlKey, isBusy } from '../in-flight';
  import {
    backendLabel,
    bindingFor,
    defaultModelFor,
    effortFor,
    fallbackChoice,
    modelsLoading,
    optionsFor,
  } from '../useBoard';
  import RoleRow from './RoleRow.vue';

  const props = defineProps<{
    dev: BoardSnapshot['dev'] | undefined;
    send: (i: WebviewIntent) => void;
  }>();

  const ROLE_META: { role: WorkerRole; label: string; hint: string }[] = [
    {
      role: 'triage',
      label: 'Triage',
      hint: 'reads the inbox, owns back-and-forth until asks are crisp',
    },
    { role: 'task', label: 'Task', hint: 'does the work, records steps, reports outcomes' },
    {
      role: 'validate',
      label: 'Validate',
      hint: 'independent pass against each task’s acceptance criteria',
    },
  ];

  const profiles = computed(() => props.dev?.profiles ?? []);

  /** Where each picker's roster came from, said on screen: a list read from the CLI just now, or
   *  the built-in sample shown because the CLI could not be profiled. Without this the two look
   *  identical and a stale sample reads as this machine's real roster. */
  const rosterSources = computed(() =>
    (props.dev?.modelChoices ?? []).map(c => ({
      backend: c.backend,
      live: c.source === 'cli',
      note: c.sourceNote,
      count: c.models.length,
    })),
  );

  const backendOf = (role: WorkerRole): ProfileBackend | undefined =>
    profiles.value.find(p => p.name === bindingFor(props.dev, role)?.profile)?.backend;

  const offlineFor = (role: WorkerRole) => {
    const backend = backendOf(role);
    return backend ? fallbackChoice(props.dev, backend) : false;
  };

  const locateOpencode = () => props.send({ type: 'pickOpencode' });

  /** The host opens a native file picker for this and answers only once it closes, so the wait is
   *  as long as the user takes — exactly the case where a second press must not open a second. */
  const locateBusy = computed(() => isBusy(controlKey('pickOpencode')));

  const onProfile = (role: WorkerRole, name: string) => {
    if (name === 'off') {
      props.send({ type: 'setRoleBinding', role, profile: 'off' });
      return;
    }
    const p = profiles.value.find(x => x.name === name);
    props.send({
      type: 'setRoleBinding',
      role,
      profile: name,
      model: defaultModelFor(props.dev, p),
    });
  };

  const onModel = (role: WorkerRole, model: string) => {
    const b = bindingFor(props.dev, role);
    if (!b || b.profile === 'off') return;
    // The new model has its OWN effort levels: carry the current one over only if it offers it,
    // never leave a level set that this model would reject.
    const levels = optionsFor(props.dev, role).find(m => m.id === model)?.effortLevels ?? [];
    const keep = b.effort && levels.includes(b.effort) ? b.effort : undefined;
    props.send({
      type: 'setRoleBinding',
      role,
      profile: b.profile,
      model,
      ...(keep ? { effort: keep } : {}),
    });
  };

  const onEffort = (role: WorkerRole, eff: { model: string; effort: string }) => {
    const b = bindingFor(props.dev, role);
    if (b && b.profile !== 'off')
      props.send({
        type: 'setRoleBinding',
        role,
        profile: b.profile,
        model: eff.model,
        // '' is the "cli default" option: send no effort at all so the CLI decides.
        ...(eff.effort ? { effort: eff.effort as EffortLevel } : {}),
      });
  };

  const uiFn = tv({
    slots: {
      section: 'rounded-xl border border-zinc-800/70 bg-zinc-900/40 p-3 space-y-3',
      head: 'flex items-center justify-between gap-2 flex-wrap',
      title: 'text-xs font-semibold text-zinc-400 uppercase tracking-wide',
      none: 'text-xs text-zinc-500',
      footer: 'text-[11px] text-zinc-600',
      code: 'font-mono',
      locate: 'flex items-center gap-2 flex-wrap',
      locateText: 'text-[11px] text-zinc-500',
      locatePath: 'font-mono text-[11px] text-zinc-500 break-all min-w-0',
      button:
        'px-2 py-0.5 rounded-md bg-zinc-800 hover:bg-zinc-700 text-[11px] text-zinc-200 border border-zinc-700 disabled:opacity-40 disabled:cursor-progress',
      pill: 'inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium border whitespace-nowrap',
      body: 'space-y-3',
      sources: 'space-y-1',
      sourceRow: 'flex items-start gap-2 flex-wrap',
      sourceText: 'text-[11px] text-zinc-500 min-w-0',
      loader:
        'fixed inset-0 z-50 flex flex-col items-center justify-center gap-2 ' +
        'bg-zinc-950/75 backdrop-blur-[2px] text-xs text-zinc-300',
      spinner: 'size-4 animate-spin text-sky-300',
    },
    variants: {
      tone: {
        warn: { pill: 'bg-rose-500/10 text-rose-300 border-rose-500/30' },
        ok: { pill: 'bg-emerald-500/10 text-emerald-300 border-emerald-500/30' },
      },
    },
  });

  const ui = uiFn();
</script>

<template>
  <section :class="ui.section()">
    <div :class="ui.head()">
      <span :class="ui.title()">Who does each kind of work</span>
      <span
        v-if="dev?.opencodePath"
        :class="ui.locatePath()"
        :title="dev.opencodePath"
        >{{ dev.opencodePath }}</span
      >
      <div
        v-else
        :class="ui.locate()"
      >
        <span
          :class="ui.pill({ tone: 'warn' })"
          title="The opencode CLI binary could not be found automatically — you can run opencode-based profiles after pointing to the binary manually"
          >opencode not found</span
        >
        <span :class="ui.locateText()">auto-lookup missed it — point us at the binary:</span>
        <button
          :class="ui.button()"
          :disabled="locateBusy"
          :aria-busy="locateBusy"
          :aria-label="
            locateBusy
              ? 'Waiting for the file picker to close'
              : 'Locate opencode — choose the CLI binary yourself'
          "
          :title="
            locateBusy
              ? BUSY_TITLE
              : `Open a file picker to choose the opencode binary on this machine. The path is remembered in this workspace's settings, and opencode accounts become usable once it is set.`
          "
          @click="locateOpencode"
        >
          {{ locateBusy ? 'Waiting for the picker…' : 'Locate opencode…' }}
        </button>
      </div>
    </div>

    <div :class="ui.body()">
      <div
        v-if="!boardReady"
        :class="ui.none()"
        :title="NOT_READ_TITLE"
      >
        Reading which accounts are in use…
      </div>
      <div
        v-else-if="profiles.length === 0"
        :class="ui.none()"
      >
        No account is in use yet — pick one below with “Use this account”, then bind it to the
        triage and task lanes.
      </div>

      <RoleRow
        v-for="m in ROLE_META"
        :key="m.role"
        :role="m.role"
        :label="m.label"
        :hint="m.hint"
        :profiles="profiles"
        :binding="bindingFor(dev, m.role) ?? { role: m.role, profile: 'off' }"
        :models="optionsFor(dev, m.role)"
        :offline="offlineFor(m.role)"
        :effort="effortFor(dev, m.role)"
        @profile="(name: string) => onProfile(m.role, name)"
        @model="(model: string) => onModel(m.role, model)"
        @effort="(eff: { model: string; effort: string }) => onEffort(m.role, eff)"
      />

      <div
        v-if="rosterSources.length"
        :class="ui.sources()"
      >
        <div
          v-for="s in rosterSources"
          :key="s.backend"
          :class="ui.sourceRow()"
        >
          <span
            :class="ui.pill({ tone: s.live ? 'ok' : 'warn' })"
            :title="
              s.live
                ? `The ${backendLabel(s.backend)} models listed above were read from that CLI on this machine just now — this is its live roster.`
                : `The ${backendLabel(s.backend)} CLI could not be profiled, so the models listed above are a built-in SAMPLE, not this machine's live roster.`
            "
          >
            {{ backendLabel(s.backend) }}:
            {{ s.live ? 'live roster' : 'fallback sample — not your real list' }}
          </span>
          <span :class="ui.sourceText()">{{ s.count }} models · {{ s.note }}</span>
        </div>
      </div>

      <div :class="ui.footer()">
        Model options come straight from your installed CLIs — the badges just above say, per CLI,
        whether you are looking at its live roster or at the built-in sample. Every entry lists its
        capabilities (tool use, vision, extended thinking…) and limits (context, max output, pricing
        per 1M tokens), so you pick on facts, not typed ids. The effort picker appears only for
        models whose CLI reports effort levels, and offers exactly the ones it reported — passed
        through as
        <span :class="ui.code()">claude --effort &lt;level&gt;</span> /
        <span :class="ui.code()">opencode run --variant &lt;level&gt;</span>;
        <span :class="ui.code()">cli default</span> leaves it to the CLI. Workers run through your
        signed-in CLI — no API keys are stored by this extension.
      </div>
    </div>

    <div
      v-if="modelsLoading(dev)"
      :class="ui.loader()"
      aria-live="polite"
      @wheel.prevent
      @touchmove.prevent
    >
      <svg
        :class="ui.spinner()"
        viewBox="0 0 24 24"
        fill="none"
        aria-hidden="true"
      >
        <circle
          class="opacity-25"
          cx="12"
          cy="12"
          r="10"
          stroke="currentColor"
          stroke-width="4"
        ></circle>
        <path
          class="opacity-75"
          fill="currentColor"
          d="M4 12a8 8 0 0 1 8-8V0C5.373 0 0 5.373 0 12h4z"
        ></path>
      </svg>
      <span>profiling model roster from your CLIs…</span>
    </div>
  </section>
</template>
