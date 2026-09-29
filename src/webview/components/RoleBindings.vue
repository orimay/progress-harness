<script setup lang="ts">
  import { tv } from 'tailwind-variants';
  import { STATUS_PILL } from '../status-palette';
  import { HEADING, PROSE_MEASURE, SURFACE } from '../hierarchy';
  import { computed } from 'vue';
  import type { BoardSnapshot, LaneRole, WebviewIntent } from '../../shared/protocol.ts';
  import { NOT_READ_TITLE, settingsReady } from '../boot';
  import { BUSY_TITLE, controlKey, isBusy } from '../in-flight';
  import { backendLabel, modelsLoading } from '../useBoard';
  import LaneChainCard from './LaneChainCard.vue';

  const props = defineProps<{
    dev: BoardSnapshot['dev'] | undefined;
    send: (i: WebviewIntent) => void;
  }>();

  const ROLE_META: { role: LaneRole; label: string; hint: string }[] = [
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
    {
      role: 'judge',
      label: 'Judge',
      hint: 'rules on a silent or ended worker — empty borrows the validate chain',
    },
    {
      role: 'mcp',
      label: 'External services',
      hint: 'answers workers’ requests to MCP services — each row runs its own agent, next row takes over when one is out',
    },
  ];

  const mcpAccounts = computed(() => props.dev?.mcpAccounts ?? []);
  const reloadMcp = () => props.send({ type: 'reloadMcp' });
  const reloadBusy = computed(() => isBusy(controlKey('reloadMcp')));
  const clock = (at: number) =>
    new Date(at).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });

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

  const locate = (backend: string) => props.send({ type: 'pickBin', backend });

  /** The host opens a native file picker for this and answers only once it closes, so the wait is
   *  as long as the user takes — exactly the case where a second press must not open a second. */
  const locateBusy = (backend: string) => isBusy(controlKey('pickBin', backend));

  const uiFn = tv({
    slots: {
      section: SURFACE.panel,
      head: 'flex items-center justify-between gap-2 flex-wrap',
      title: HEADING.panel,
      none: 'text-xs text-zinc-400',
      footer: `text-[11px] text-zinc-450 ${PROSE_MEASURE}`,
      code: 'font-mono',
      locate: 'flex items-center gap-2 flex-wrap',
      locateText: 'text-[11px] text-zinc-400',
      locatePath: 'font-mono text-[11px] text-zinc-400 break-all min-w-0',
      button:
        'px-2 py-0.5 rounded-md bg-zinc-800 hover:bg-zinc-700 text-[11px] text-zinc-200 border border-zinc-700 disabled:opacity-40 disabled:cursor-progress',
      pill: 'inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium border whitespace-nowrap',
      // 24px BETWEEN ROLES against 6px inside one. At 12px each role's own trailing hint sat as
      // close to the NEXT role's heading as to its own controls, so the three groups ran together.
      body: 'space-y-6',
      sources: 'space-y-1',
      sourceRow: 'flex items-start gap-2 flex-wrap',
      sourceText: 'text-[11px] text-zinc-400 min-w-0',
      loader:
        'fixed inset-0 z-50 flex flex-col items-center justify-center gap-2 ' +
        'bg-zinc-950/75 backdrop-blur-[2px] text-xs text-zinc-300',
      spinner: 'size-4 animate-spin text-sky-300',
    },
    variants: {
      tone: {
        warn: { pill: STATUS_PILL.fault },
        ok: { pill: STATUS_PILL.active },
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
        title="Each lane runs the first row of its list that it can. A row below is a stand-in, reached when everything above it is capped, signed out, switched off, or cannot do what the work needs."
        >Who does each kind of work</span
      >
      <template
        v-for="b in dev?.backends ?? []"
        :key="b.id"
      >
        <span
          v-if="b.path"
          :class="ui.locatePath()"
          :title="b.path"
          >{{ b.path }}</span
        >
        <div
          v-else
          :class="ui.locate()"
        >
          <span
            :class="ui.pill({ tone: 'warn' })"
            :title="`The ${b.label} CLI binary could not be found automatically — you can run ${b.label} profiles after pointing to the binary manually`"
            >{{ b.label }} not found</span
          >
          <span :class="ui.locateText()">auto-lookup missed it — point us at the binary:</span>
          <button
            :class="ui.button()"
            :disabled="locateBusy(b.id)"
            :aria-busy="locateBusy(b.id)"
            :aria-label="
              locateBusy(b.id)
                ? 'Waiting for the file picker to close'
                : `Locate ${b.label} — choose the CLI binary yourself`
            "
            :title="
              locateBusy(b.id)
                ? BUSY_TITLE
                : `Open a file picker to choose the ${b.label} binary on this machine. The path is remembered in your settings, and ${b.label} accounts become usable once it is set.`
            "
            @click="locate(b.id)"
          >
            {{ locateBusy(b.id) ? 'Waiting for the picker…' : `Locate ${b.label}…` }}
          </button>
        </div>
      </template>
    </div>

    <div :class="ui.body()">
      <div
        v-if="!settingsReady"
        :class="ui.none()"
        :title="NOT_READ_TITLE"
      >
        Reading which accounts are in use…
      </div>
      <div
        v-else-if="profiles.length === 0"
        :class="ui.none()"
      >
        No account is in use yet — pick one below with “Use this account”, then add it to the
        triage and task lanes.
      </div>

      <template
        v-for="m in ROLE_META"
        :key="m.role"
      >
        <LaneChainCard
          :dev="dev"
          :role="m.role"
          :label="m.label"
          :hint="m.hint"
          :send="send"
        />
        <div
          v-if="m.role === 'mcp' && mcpAccounts.length"
          :class="ui.sources()"
        >
          <div
            v-for="a in mcpAccounts"
            :key="a.profile"
            :class="ui.sourceRow()"
          >
            <span
              :class="ui.pill({ tone: a.heldUntil || a.signedOut ? 'warn' : 'ok' })"
              :title="
                a.signedOut
                  ? 'Signed out — sign it in from the Profiles tab. Tasks that need only it wait until then.'
                  : a.heldUntil
                    ? `Out of tokens until ${clock(a.heldUntil)} — requests go to the next row that has the service.`
                    : 'Services this account reported connected, as workers are told.'
              "
            >
              {{ a.profile
              }}{{ a.signedOut ? ' · signed out' : a.heldUntil ? ` · out until ${clock(a.heldUntil)}` : '' }}
            </span>
            <span :class="ui.sourceText()">{{
              a.services === undefined
                ? 'not listed yet'
                : a.services.length
                  ? a.services.join(', ')
                  : 'no services connected'
            }}{{ a.needsAuth?.length ? ` · needs sign-in: ${a.needsAuth.join(', ')}` : '' }}</span>
          </div>
          <button
            :class="ui.button()"
            :disabled="reloadBusy"
            :aria-busy="reloadBusy"
            title="Ask every account which MCP services it has connected now. New workers are told the new list."
            @click="reloadMcp"
          >
            {{ reloadBusy ? 'Reloading…' : 'Reload MCP list' }}
          </button>
        </div>
      </template>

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
                ? `The ${backendLabel(dev, s.backend)} models listed above were read from that CLI on this machine just now — this is its live roster.`
                : `The ${backendLabel(dev, s.backend)} could not be profiled, so the models listed above are a built-in SAMPLE, not this machine's live roster.`
            "
          >
            {{ backendLabel(dev, s.backend) }}:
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
