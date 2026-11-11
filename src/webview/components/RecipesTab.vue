<script setup lang="ts">
  import { tv } from 'tailwind-variants';
  import { computed, onActivated, onMounted, reactive, watch } from 'vue';
  import type { BoardRecipe, BoardSnapshot, WebviewIntent } from '../../shared/protocol';
  import { renderMarkdown } from '../md';
  import {
    askRecipeChange,
    recipeChangeStage,
    bodyText,
    draftsOf,
    type FieldDraft,
    markdownOf,
    recipeFields,
    editIntent,
    editRecipe,
    loadRecipes,
    pinRecipe,
    recipeBusy,
    recipeKey,
    recipeList,
    recipesFailure,
    recipesStatus,
    revertRecipe,
  } from '../recipes';
  import { openTask } from '../nav';
  import { BTN, HEADING, PROSE_MEASURE, SURFACE } from '../hierarchy';
  import { STATUS_PILL, type Status } from '../status-palette';

  const props = defineProps<{ snapshot: BoardSnapshot; send: (i: WebviewIntent) => void }>();
  const root = computed(() => props.snapshot.root ?? null);
  const load = () => loadRecipes(root.value);
  onMounted(load);
  onActivated(load);
  watch(root, load);

  const key = recipeKey;
  const busy = (r: BoardRecipe) => recipeBusy.value === key(r);
  const editing = reactive<Record<string, { drafts: FieldDraft[]; probe: string; bad: boolean }>>({});
  const startEdit = (r: BoardRecipe) => {
    editing[key(r)] = { drafts: draftsOf(r.body), probe: '', bad: false };
  };
  const cancelEdit = (r: BoardRecipe) => {
    delete editing[key(r)];
  };
  const save = (r: BoardRecipe) => {
    const form = editing[key(r)];
    if (!form) return;
    const body = bodyText(form.drafts);
    form.bad = body === null || !editIntent(r, body, form.probe);
    if (body !== null && editRecipe(r, body, form.probe)) delete editing[key(r)];
  };
  const asking = reactive<Record<string, string>>({});
  const sendAsk = (r: BoardRecipe) => {
    if (!askRecipeChange(r, asking[key(r)] ?? '')) return;
    delete asking[key(r)];
    sending[key(r)] = true;
  };
  /** Sent, not yet on the board: shown as Sending until the snapshot carries it. */
  const sending = reactive<Record<string, true>>({});
  const stages = computed(() => Object.fromEntries(recipeList.value.map(r => [key(r), recipeChangeStage(props.snapshot, r.op)])));
  watch(stages, (now, was) => {
    for (const k of Object.keys(now)) {
      if (now[k]) delete sending[k];
      else if (was?.[k]) load(); // the change landed (or was dropped): show the new body
    }
  });
  const STAGE_TEXT = {
    triage: 'Waiting for triage to file it',
    queued: 'Queued for an agent',
    working: 'An agent is rewriting it',
    checking: 'Being checked by trial',
    blocked: 'Stuck: open the task',
  } as const;
  const pending = (r: BoardRecipe) => stages.value[key(r)] ?? (sending[key(r)] ? { stage: 'sending' as const } : null);
  const cancelAsk = (r: BoardRecipe) => {
    delete asking[key(r)];
  };
  const rows = (text: string) => Math.min(14, Math.max(2, text.split('\n').length + 1));
  const scopeName = (scope: string) => (scope === '' ? 'machine' : scope.split('/').pop());
  const verified = (at: null | string) => (at ? `verified ${at.slice(0, 16).replace('T', ' ')}` : 'never verified');
  /** Trust said in words on a pill; colour only repeats it. */
  const TRUST_TONE: Record<BoardRecipe['trust'], Status> = { trusted: 'active', trialled: 'open', untrusted: 'question' };

  const LOCK_HINT = 'Locked: agents cannot change it on their own; you still can';
  const TRUST_HINT: Record<BoardRecipe['trust'], string> = {
    trusted: 'Trusted: written by you, the harness or the built-in seed',
    trialled: 'Trialled: an agent wrote it and a trial run passed; Lock to keep it as is',
    untrusted: 'Untrusted: an agent wrote it and no trial has passed yet',
  };

  const ui = tv({
    slots: {
      list: 'space-y-2',
      card: SURFACE.panel,
      head: 'flex items-start justify-between gap-2',
      title: `${HEADING.lead} font-mono break-all`,
      pills: 'flex shrink-0 gap-1',
      pill: 'text-[10px] font-medium rounded-full border px-2 py-0.5',
      meta: 'text-[11px] text-zinc-450',
      reason: `text-xs text-zinc-400 ${PROSE_MEASURE}`,
      actions: 'flex items-center gap-2',
      pending: 'flex items-center gap-2 rounded border border-sky-800 bg-sky-950/40 px-2 py-1.5 text-sm text-sky-200',
      link: 'text-sky-300 underline underline-offset-2 hover:text-sky-200',
      button: `${BTN.secondary} rounded-md text-[11px] px-2 py-1`,
      form: 'space-y-2',
      label: 'block text-[11px] font-medium text-zinc-300 space-y-1',
      input: 'w-full px-3 py-1.5 rounded-lg bg-zinc-950 border border-zinc-500 text-sm font-mono',
      submit: `${BTN.primary} rounded-md text-[11px] px-2 py-1`,
      summary: `${HEADING.group} cursor-pointer`,
      history: 'mt-1 space-y-1 text-[11px] text-zinc-400',
      historyRow: 'flex items-center gap-2',
      fields: 'space-y-2',
      fieldLabel: HEADING.group,
      md: `md text-xs text-zinc-300 ${PROSE_MEASURE}`,
      chips: 'flex flex-wrap gap-1',
      chip: 'text-[11px] font-mono text-zinc-300 bg-zinc-800 rounded px-1.5 py-0.5',
      code: 'text-[11px] font-mono text-zinc-300 whitespace-pre-wrap',
      check: 'flex items-center gap-2 text-[11px] font-medium text-zinc-300',
    },
  })();
</script>

<template>
  <section class="recipes-tab space-y-2">
    <p v-if="recipesFailure" role="alert">{{ recipesFailure }}</p>
    <p v-if="recipesStatus === 'loading' && recipeList.length === 0" :class="ui.meta()">Loading recipes…</p>
    <p v-else-if="recipesStatus === 'loaded' && recipeList.length === 0" :class="ui.meta()">
      No learned recipes yet: checks run the built-in ones.
    </p>
    <ul aria-label="Recipes" :class="ui.list()">
      <li v-for="r in recipeList" :key="key(r)" :data-recipe="r.op" :class="ui.card()">
        <header :class="ui.head()">
          <strong :class="ui.title()">{{ r.op }}</strong>
          <span :class="ui.pills()">
            <span v-if="r.pinned" :title="LOCK_HINT" :class="[ui.pill(), STATUS_PILL.neutral]">locked</span>
            <span :data-trust="r.trust" :title="TRUST_HINT[r.trust]" :class="[ui.pill(), STATUS_PILL[TRUST_TONE[r.trust]]]">{{ r.trust }}</span>
          </span>
        </header>
        <p :class="ui.meta()">
          <span :title="r.scope || 'all projects on this machine'">{{ scopeName(r.scope) }}</span>
          · v{{ r.version }} · {{ verified(r.lastVerified) }} · from {{ r.source }}
        </p>
        <p :class="ui.reason()">{{ r.reason }}</p>
        <dl v-if="!editing[key(r)]" :class="ui.fields()">
          <div v-for="f in recipeFields(r.body)" :key="f.key" :data-field="f.key">
            <dt :class="ui.fieldLabel()">{{ f.label }}</dt>
            <dd v-if="f.kind === 'text'" :class="ui.md()" v-html="renderMarkdown(markdownOf(f.value))"></dd>
            <dd v-else-if="f.kind === 'list'"><ul :class="ui.chips()"><li v-for="v in f.value" :key="v" :title="`${f.label}: ${v}`" :class="ui.chip()">{{ v }}</li></ul></dd>
            <dd v-else-if="f.kind === 'flag'" :class="ui.meta()">{{ f.value ? 'yes' : 'no' }}</dd>
            <dd v-else><pre :class="ui.code()">{{ JSON.stringify(f.value, null, 2) }}</pre></dd>
          </div>
        </dl>
        <div :class="ui.actions()">
          <button
            type="button"
            :class="ui.button()"
            :disabled="busy(r)"
            :aria-busy="busy(r)"
            :title="r.pinned ? 'Let agents revise it again' : 'Stop agents from changing it on their own'"
            :aria-label="`${r.pinned ? 'Unlock' : 'Lock'} ${r.op}`" @click="pinRecipe(r, !r.pinned)">
            {{ r.pinned ? 'Unlock' : 'Lock' }}
          </button>
          <button
            v-if="asking[key(r)] === undefined && !pending(r)"
            type="button"
            :class="ui.button()"
            title="Describe the change; an agent rewrites it and a trial must pass before it saves"
            :aria-label="`Change ${r.op} with words`"
            @click="asking[key(r)] = ''"
          >
            Change with words
          </button>
          <button v-if="!editing[key(r)]" type="button" :class="ui.button()" :aria-label="`Edit ${r.op}`" @click="startEdit(r)">Edit</button>
        </div>
        <div v-if="pending(r)" role="status" aria-live="polite" :class="ui.pending()">
          <svg class="size-3 shrink-0 animate-spin text-sky-300" viewBox="0 0 24 24" fill="none" aria-hidden="true">
            <circle class="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" stroke-width="4"></circle>
            <path class="opacity-75" fill="currentColor" d="M4 12a8 8 0 0 1 8-8V0C5.373 0 0 5.373 0 12h4z"></path>
          </svg>
          <span>Change requested · {{ pending(r)!.stage === 'sending' ? 'Sending…' : STAGE_TEXT[pending(r)!.stage as keyof typeof STAGE_TEXT] }}</span>
          <button
            v-if="'taskId' in pending(r)!"
            type="button"
            :class="ui.link()"
            :title="`Open the task changing ${r.op}`"
            :aria-label="`Open task changing ${r.op}`"
            @click="openTask((pending(r) as { taskId: string }).taskId)"
          >Open task</button>
        </div>
        <form v-if="asking[key(r)] !== undefined" :class="ui.form()" @submit.prevent="sendAsk(r)" @keydown.esc="cancelAsk(r)">
          <label :class="ui.label()">
            <span>What to change<span :class="ui.meta()"> · an agent rewrites it, a trial must pass</span></span>
            <textarea v-model="asking[key(r)]" rows="3" :class="ui.input()" :aria-label="`What to change in ${r.op}`" />
          </label>
          <div :class="ui.actions()">
            <button type="submit" :class="ui.submit()" :disabled="busy(r)" :aria-busy="busy(r)" :aria-label="`Send change for ${r.op}`">Send</button>
            <button type="button" :class="ui.button()" :aria-label="`Cancel change for ${r.op}`" @click="cancelAsk(r)">Cancel</button>
          </div>
        </form>
        <form v-if="editing[key(r)]" :class="ui.form()" @submit.prevent="save(r)" @keydown.esc="cancelEdit(r)">
          <template v-for="d in editing[key(r)]!.drafts" :key="d.field.key">
            <label v-if="d.field.kind === 'flag'" :class="ui.check()">
              <input v-model="d.flag" type="checkbox" :aria-label="`${d.field.label} of ${r.op}`" />
              <span>{{ d.field.label }}</span>
            </label>
            <label v-else :class="ui.label()">
              <span>{{ d.field.label }}<span v-if="d.field.kind === 'list'" :class="ui.meta()"> · one per line</span><span v-else-if="d.field.kind === 'text'" :class="ui.meta()"> · Markdown</span><span v-else :class="ui.meta()"> · JSON</span></span>
              <textarea v-model="d.text" :rows="rows(d.text)" :class="ui.input()" :aria-label="`${d.field.label} of ${r.op}`" />
            </label>
          </template>
          <label :class="ui.label()">
            <span>Trial command<span :class="ui.meta()"> · runs before saving; must pass</span></span>
            <input v-model="editing[key(r)]!.probe" :class="ui.input()" :aria-label="`Trial command for ${r.op}`" />
          </label>
          <p v-if="editing[key(r)]!.bad" role="alert" :class="ui.meta()">A JSON field does not parse, or the trial command is empty.</p>
          <div :class="ui.actions()">
            <button type="submit" :class="ui.submit()" :disabled="busy(r)" :aria-busy="busy(r)" :aria-label="`Trial and save ${r.op}`">Trial and save</button>
            <button type="button" :class="ui.button()" :aria-label="`Cancel editing ${r.op}`" @click="cancelEdit(r)">Cancel</button>
          </div>
        </form>
        <details>
          <summary :class="ui.summary()">History ({{ r.history.length }})</summary>
          <ol :class="ui.history()">
            <li v-for="h in r.history" :key="h.version" :data-version="h.version" :class="ui.historyRow()">
              <span>v{{ h.version }} · {{ h.at.slice(0, 10) }} · {{ h.source }}{{ h.auto ? ' (auto)' : '' }} — {{ h.reason }}</span>
              <button
                v-if="h.version !== r.version"
                type="button"
                :class="ui.button()"
                :disabled="busy(r)"
                :aria-busy="busy(r)"
                :aria-label="`Revert ${r.op} to v${h.version}`"
                @click="revertRecipe(r, h.version)"
              >
                Revert
              </button>
            </li>
          </ol>
        </details>
      </li>
    </ul>
  </section>
</template>
