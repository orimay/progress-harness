<script setup lang="ts">
  import { tv } from 'tailwind-variants';
  import { computed, onActivated, onMounted, ref, watch } from 'vue';
  import type { BoardGuidanceEntry, BoardSnapshot, WebviewIntent } from '../../shared/protocol.ts';
  import { boardReady } from '../boot';
  import { sendTracked } from '../bridge';
  import {
    AGENT_PLACES,
    entryBody,
    entryScopes,
    entryTitle,
    exclusiveScope,
    filterGuidance,
    GUIDANCE_SCOPES,
    type GuidanceFilter,
    groupGuidance,
    groupHint,
    guidanceEntries,
    guidanceFailure,
    guidanceStatus,
    loadGuidance,
    ruleText,
    scopeLabel,
    SUBJECT_SCOPE,
    subjectTags,
  } from '../guidance';
  import { BTN, HEADING, PROSE_MEASURE, SURFACE } from '../hierarchy';
  import { autoGrow } from '../textbox';
  import SkeletonRows from './SkeletonRows.vue';

  /**
   * GUIDANCE FOR AGENTS — standing rules filed under tags, which every worker whose task carries a
   * tag is briefed with. The user writes guidance in their own words; triage splits it into rules,
   * picks or coins the tags and writes the titles (`captureGuidance` in the host). The index below
   * is the tracker's topic index, read and pruned through its `topic` page.
   */
  const props = defineProps<{ snapshot: BoardSnapshot; send: (i: WebviewIntent) => void }>();

  // Read on mount, not on `boardReady`: the index is its own read, and the board's first snapshot
  // can still be pending while the tracker already answers this.
  const root = computed(() => props.snapshot.root ?? null);
  const load = () => loadGuidance(root.value);
  onMounted(load);
  // Kept alive between visits: coming back re-reads, since a worker may have filed a rule since.
  onActivated(() => {
    if (guidanceStatus.value === 'loaded') load();
  });
  watch(boardReady, ready => {
    if (ready && guidanceStatus.value !== 'loaded') load();
  });
  // Another folder's index is not this one's: a switch reads the new folder's.
  watch(root, load);

  /** Guidance sent from here that triage has not filed yet. */
  const pending = computed(() => (props.snapshot.inbox ?? []).filter(m => m.guidance));
  // A pending message that leaves the inbox has just been filed: read the index it went into.
  watch(
    () => pending.value.map(m => m.id),
    (now, before) => {
      if (before.some(id => !now.includes(id))) load();
    },
  );

  /** Which scope the index shows — every entry, or only those one scope reaches. */
  const filter = ref<GuidanceFilter>('all');
  /** Only the kinds that hold a rule, each with its count — an empty one has nothing to show. */
  const filters = computed(() =>
    [
      { value: 'all' as GuidanceFilter, label: 'All', hint: 'Every rule agents are given.' },
      ...GUIDANCE_SCOPES.map(s => ({ value: s.tag as GuidanceFilter, label: s.label, hint: s.hint })),
      { value: 'subject' as GuidanceFilter, label: SUBJECT_SCOPE.label, hint: SUBJECT_SCOPE.hint },
    ]
      .map(f => ({ ...f, count: filterGuidance(guidanceEntries.value, f.value).length }))
      .filter(f => f.value === 'all' || f.value === filter.value || f.count > 0),
  );
  const groups = computed(() => groupGuidance(filterGuidance(guidanceEntries.value, filter.value)));
  /** The index in two parts: groups by role or step (scope tags), then groups by topic. */
  const sections = computed(() =>
    [
      {
        key: 'scope',
        title: 'By role and step',
        hint: 'Told by who the agent is, or at a step of a task.',
        groups: groups.value.filter(g => scopeLabel(g.tag)),
      },
      {
        key: 'topic',
        title: 'By topic',
        hint: 'Told only to workers whose task carries the topic.',
        groups: groups.value.filter(g => !scopeLabel(g.tag)),
      },
    ].filter(s => s.groups.length > 0),
  );
  const groupLabel = (tag: string) => scopeLabel(tag) ?? tag;
  /** Groups the user folded shut; every group starts open. */
  const collapsed = ref(new Set<string>());
  const toggleGroup = (tag: string, open: boolean) => {
    const next = new Set(collapsed.value);
    if (open) next.delete(tag);
    else next.add(tag);
    collapsed.value = next;
  };
  const allCollapsed = computed(() => groups.value.every(g => collapsed.value.has(g.tag)));
  const toggleAll = () => {
    collapsed.value = allCollapsed.value ? new Set() : new Set(groups.value.map(g => g.tag));
  };

  const draft = ref('');
  /** Scope tags picked for the guidance being written; none = the agent files it by subject. */
  const draftScope = ref<string[]>([]);
  watch(draftScope, (now, before) => {
    draftScope.value = exclusiveScope(now, before);
  });
  const draftRef = ref<HTMLTextAreaElement | null>(null);
  const sending = ref(false);
  const sendFailure = ref<null | string>(null);
  const canSend = computed(() => !sending.value && draft.value.trim() !== '');

  const sendGuidance = async () => {
    if (!canSend.value) return;
    sending.value = true;
    sendFailure.value = null;
    try {
      await sendTracked({
        type: 'addGuidance',
        text: draft.value,
        ...(draftScope.value.includes(AGENT_PLACES.value)
          ? { agentPlaces: true }
          : draftScope.value.length > 0
            ? { scope: [...draftScope.value] }
            : {}),
      });
      draft.value = '';
      draftScope.value = [];
      autoGrow(draftRef.value);
    } catch (err) {
      sendFailure.value = err instanceof Error ? err.message : String(err);
    } finally {
      sending.value = false;
    }
  };

  /** The entry waiting on the user's second click before it is removed for good, keyed by the tag
   *  it was clicked under — a multi-tag entry is listed under each, and only that one asks. */
  const confirming = ref<null | string>(null);
  const removing = ref<null | string>(null);
  const removeFailure = ref<null | string>(null);
  const remove = async (entryId: string) => {
    removing.value = entryId;
    removeFailure.value = null;
    try {
      await sendTracked({ type: 'removeGuidance', entryId });
    } catch (err) {
      removeFailure.value = err instanceof Error ? err.message : String(err);
    } finally {
      removing.value = null;
      confirming.value = null;
    }
  };

  /**
   * EDIT MODE for one entry, keyed like `confirming`. The user's original words show only here:
   * adjusting them REGENERATES every entry split from that message, while the fields below them
   * change this one entry directly.
   */
  const editing = ref<null | string>(null);
  const editTags = ref('');
  const editScope = ref<string[]>([]);
  watch(editScope, (now, before) => {
    editScope.value = exclusiveScope(now, before);
  });
  const editTitle = ref('');
  const editRule = ref('');
  const editBrief = ref('');
  const editWords = ref('');
  const saving = ref(false);
  const editFailure = ref<null | string>(null);

  const startEdit = (key: string, e: BoardGuidanceEntry) => {
    editing.value = key;
    editTags.value = subjectTags(e.tags).join(', ');
    editScope.value = entryScopes(e).map(s => s.tag);
    editTitle.value = entryTitle(e);
    editRule.value = entryBody(e);
    editBrief.value = e.rule ?? '';
    editWords.value = e.source?.text ?? '';
    editFailure.value = null;
  };
  const stopEdit = () => {
    editing.value = null;
    editFailure.value = null;
  };

  /** Every entry split from the same message as `e` — what a regenerate replaces. */
  const siblings = (e: BoardGuidanceEntry) =>
    guidanceEntries.value.filter(other => other.source && other.source.id === e.source?.id);

  const submitEdit = async (intent: WebviewIntent) => {
    saving.value = true;
    editFailure.value = null;
    try {
      await sendTracked(intent);
      stopEdit();
    } catch (err) {
      editFailure.value = err instanceof Error ? err.message : String(err);
    } finally {
      saving.value = false;
    }
  };
  const saveEntry = (e: BoardGuidanceEntry) =>
    submitEdit({
      type: 'editGuidance',
      entryId: e.id,
      tags: [...subjectTags(editTags.value.split(',').map(t => t.trim()).filter(Boolean)), ...editScope.value],
      text: ruleText(editTitle.value, editRule.value),
      rule: editBrief.value.trim(),
    });
  const regenerate = (e: BoardGuidanceEntry) =>
    e.source && submitEdit({ type: 'regenerateGuidance', messageId: e.source.id, text: editWords.value });

  /**
   * ONE TAG'S OWN ACTIONS, keyed by the tag: rename it (every rule under it moves to the new name)
   * or file a rule under it directly. Either is held to the checks triage files by, and a refusal
   * shows inline with the user's words kept.
   */
  const tagAction = ref<null | { tag: string; kind: 'add' | 'rename' }>(null);
  const renameTo = ref('');
  const newTitle = ref('');
  const newRule = ref('');
  const newBrief = ref('');
  const tagSaving = ref(false);
  const tagFailure = ref<null | string>(null);
  const openTagAction = (tag: string, kind: 'add' | 'rename') => {
    tagAction.value = { tag, kind };
    renameTo.value = tag;
    newTitle.value = '';
    newRule.value = '';
    newBrief.value = '';
    tagFailure.value = null;
  };
  const closeTagAction = () => {
    tagAction.value = null;
    tagFailure.value = null;
  };
  const submitTagAction = async (intent: WebviewIntent) => {
    tagSaving.value = true;
    tagFailure.value = null;
    try {
      await sendTracked(intent);
      closeTagAction();
    } catch (err) {
      tagFailure.value = err instanceof Error ? err.message : String(err);
    } finally {
      tagSaving.value = false;
    }
  };
  const renameTag = (tag: string) => submitTagAction({ type: 'renameGuidanceTag', from: tag, to: renameTo.value.trim() });
  const addRule = (tag: string) =>
    submitTagAction({
      type: 'addGuidanceRule',
      tag,
      text: ruleText(newTitle.value, newRule.value),
      rule: newBrief.value.trim(),
    });

  const ui = tv({
    slots: {
      form: SURFACE.panel,
      heading: HEADING.panel,
      hint: `text-[11px] text-zinc-450 ${PROSE_MEASURE}`,
      input:
        'w-full px-3 py-1.5 rounded-lg bg-zinc-950 border border-zinc-500 text-sm resize-none overflow-y-auto',
      foot: 'flex items-center gap-2',
      scopePicker: 'flex flex-wrap items-center gap-x-3 gap-y-1 border-0 p-0 m-0',
      scopeLegend: 'text-[11px] font-medium text-zinc-300 pr-1',
      scopeOption: 'inline-flex items-center gap-1 text-[11px] text-zinc-300 cursor-pointer',
      filters: 'flex flex-wrap items-center gap-1',
      foldAll: `${BTN.secondary} rounded-md text-[11px] px-2 py-0.5`,
      filterLabel: 'text-[11px] text-zinc-400 pr-1',
      filterButton: 'rounded-md text-[11px] px-2 py-0.5 border border-zinc-700 text-zinc-300 aria-pressed:bg-zinc-700 aria-pressed:text-zinc-100',
      scope: 'text-[10px] font-medium text-sky-100 bg-sky-900/60 rounded px-1.5 py-0.5',
      submit: BTN.primary,
      alert: 'text-xs text-rose-200',
      pending: 'space-y-1.5',
      pendingItem: 'rounded-lg bg-zinc-950/50 px-3 py-2 text-xs text-zinc-300 whitespace-pre-wrap',
      pendingState: 'block text-[11px] text-zinc-450 pt-1',
      index: 'space-y-2',
      indexHeading: HEADING.panel,
      empty: 'text-xs text-zinc-450 bg-zinc-900/40 border border-zinc-800/70 rounded-xl p-3',
      group: `${SURFACE.panel} border-l-2 border-l-sky-700`,
      sectionHeading: 'text-xs font-semibold uppercase tracking-wide text-zinc-300 pt-2',
      explainer: `${SURFACE.panel} text-xs text-zinc-300`,
      explainerBody: `space-y-2 pt-2 ${PROSE_MEASURE}`,
      explainerList: 'list-disc pl-4 space-y-1.5',
      summary: 'cursor-pointer',
      summaryHead: 'inline-flex flex-wrap items-baseline gap-x-2',
      tagKind: 'text-[11px] text-zinc-400',
      tagName: 'text-sm font-semibold text-zinc-100 font-mono',
      count: 'text-[11px] text-zinc-400',
      description: `block text-xs text-zinc-400 pt-0.5 ${PROSE_MEASURE}`,
      tagTools: 'space-y-2 pt-2',
      entries: 'space-y-2 pt-1',
      entry: 'rounded-lg bg-zinc-950/50 px-3 py-2 space-y-1',
      entryHead: 'flex items-start gap-2',
      entryTitle: 'text-[13px] font-medium text-zinc-100 flex-1',
      entryId: 'text-[10px] font-mono text-zinc-450 shrink-0 pt-0.5',
      entryTags: 'flex flex-wrap items-baseline gap-1',
      toldLabel: 'text-[10px] text-zinc-450 pr-0.5',
      tag: 'text-[10px] font-mono text-zinc-300 bg-zinc-800 rounded px-1.5 py-0.5',
      entryBody: `text-xs text-zinc-300 whitespace-pre-wrap ${PROSE_MEASURE}`,
      actions: 'flex items-center gap-2',
      remove: `${BTN.destructive} rounded-md text-[11px] px-2 py-1`,
      keep: `${BTN.secondary} rounded-md text-[11px] px-2 py-1`,
      edit: `${BTN.secondary} rounded-md text-[11px] px-2 py-1`,
      editor: 'space-y-3 pt-1',
      editPart: 'space-y-1.5',
      fieldLabel: 'block text-[11px] font-medium text-zinc-300',
      field: 'w-full px-2 py-1 rounded-md bg-zinc-950 border border-zinc-500 text-xs',
      siblingList: 'list-disc pl-4 text-[11px] text-zinc-400',
      save: `${BTN.primary} rounded-md text-[11px] px-2 py-1`,
    },
    variants: {
      scope: { true: { tagName: 'font-sans' } },
      topic: { true: { group: 'border-l-violet-500 bg-violet-950/20' } },
    },
  })();
</script>

<template>
  <details
    :class="ui.explainer()"
    data-guidance-explainer
    open
  >
    <summary :class="ui.heading({ class: 'cursor-pointer' })">
      How guidance works
    </summary>
    <div :class="ui.explainerBody()">
      <p>
        A <strong>rule</strong> is a short instruction for the agents that work in this folder: a one-line title, and
        the detail under it. Each rule says <strong>when</strong> agents are told it, in one of four ways:
      </p>
      <ul :class="ui.explainerList()">
        <li>
          <strong>In a brief</strong> — <em>Everywhere</em>, <em>Task workers</em>, <em>Triage</em>,
          <em>Validators</em>. Given to that kind of agent when its run begins, and kept the whole run. For how to
          work in general: “write prompts tersely”.
        </li>
        <li>
          <strong>As a step of a task</strong> — <em>At task start</em>, <em>At each progress log</em>,
          <em>At task end</em>. Shown to the task worker at that point as a checklist it must confirm before it goes
          on; at task end it cannot finish until it has. For things to do then: “commit all work before finishing”.
        </li>
        <li>
          <strong>On a topic</strong> — a name such as <code>webview</code> or <code>tests</code>, listed under
          <em>By topic</em> below, in violet. Told only to workers whose task carries that topic. For knowledge about one part
          of the project. An agent names a new topic when nothing fits.
        </li>
        <li>
          <strong>On questions</strong> — read when an agent is about to ask you something. If a rule answers it,
          the agent goes on without asking.
        </li>
      </ul>
      <p>
        <em>Task workers</em> or <em>At task start</em>? A <em>Task workers</em> rule is background the worker keeps
        in mind all through the task. An <em>At task start</em> rule is a thing it must do, once, before it begins.
      </p>
      <p>
        To add guidance, write it below in your own words. An agent splits it into rules, titles them and files
        each under a topic. Tick a box under <em>When agents are told</em> to put it in a brief or make it a step.
      </p>
    </div>
  </details>

  <form
    :class="ui.form()"
    aria-labelledby="guidance-add-title"
    @submit.prevent="sendGuidance"
  >
    <h2
      id="guidance-add-title"
      :class="ui.heading()"
    >
      Tell agents something
    </h2>
    <p
      id="guidance-add-hint"
      :class="ui.hint()"
    >
      Write it the way you would say it. With no box ticked, an agent files it under a topic.
    </p>
    <label
      for="guidance-text"
      class="sr-only"
      >Guidance for agents</label
    >
    <textarea
      id="guidance-text"
      ref="draftRef"
      v-model="draft"
      :class="ui.input()"
      rows="3"
      style="min-height: 72px; max-height: 240px"
      aria-describedby="guidance-add-hint"
      title="Your guidance for agents, in your own words. An agent turns it into rules."
      placeholder="All testing is black-box only: assert what a user or caller can observe, never internals."
      @input="autoGrow(draftRef)"
      @keydown.meta.enter.prevent="sendGuidance"
      @keydown.ctrl.enter.prevent="sendGuidance"
    />
    <fieldset :class="ui.scopePicker()">
      <legend :class="ui.scopeLegend()">When agents are told</legend>
      <label
        v-for="s in GUIDANCE_SCOPES"
        :key="s.tag"
        :class="ui.scopeOption()"
        :title="s.hint"
      >
        <input
          v-model="draftScope"
          type="checkbox"
          :value="s.tag"
          :title="s.hint"
        >
        {{ s.label }}
      </label>
      <label
        :class="ui.scopeOption()"
        :title="AGENT_PLACES.hint"
      >
        <input
          v-model="draftScope"
          type="checkbox"
          :value="AGENT_PLACES.value"
          :title="AGENT_PLACES.hint"
        >
        {{ AGENT_PLACES.label }}
      </label>
    </fieldset>
    <p
      v-if="sendFailure"
      role="alert"
      :class="ui.alert()"
    >
      Not sent: {{ sendFailure }}
    </p>
    <div :class="ui.foot()">
      <button
        type="submit"
        :class="ui.submit()"
        :disabled="!canSend"
        :aria-busy="sending"
        :title="canSend || sending ? 'Send this to an agent to file as rules (⌘/Ctrl+Enter)' : 'Write something first'"
      >
        {{ sending ? 'Sending…' : 'Send to agents' }}
      </button>
    </div>
    <section
      v-if="pending.length > 0"
      :class="ui.pending()"
      aria-labelledby="guidance-pending-title"
    >
      <h3
        id="guidance-pending-title"
        :class="ui.heading()"
        title="Guidance you sent that an agent has not filed into the index yet."
      >
        Waiting to be filed
      </h3>
      <ul
        aria-label="Guidance waiting to be filed"
        :class="ui.pending()"
      >
        <li
          v-for="m in pending"
          :key="m.id"
          :class="ui.pendingItem()"
          :data-message-id="m.id"
        >
          {{ m.text }}
          <span :class="ui.pendingState()">{{
            m.state === 'triaging' ? 'An agent is filing it now.' : 'Queued for an agent.'
          }}</span>
        </li>
      </ul>
    </section>
  </form>

  <section
    :class="ui.index()"
    aria-labelledby="guidance-index-title"
  >
    <h2
      id="guidance-index-title"
      :class="ui.indexHeading()"
    >
      What agents are told
    </h2>
    <div
      role="group"
      aria-label="Show rules by when agents are told"
      :class="ui.filters()"
    >
      <span :class="ui.filterLabel()">Show</span>
      <button
        v-for="f in filters"
        :key="f.value"
        type="button"
        :class="ui.filterButton()"
        :aria-label="f.label"
        :aria-pressed="filter === f.value"
        :title="f.hint"
        @click="filter = f.value"
      >
        {{ f.label }} <span :class="ui.count()">{{ f.count }}</span>
      </button>
    </div>
    <button
      v-if="groups.length > 0"
      type="button"
      :class="ui.foldAll()"
      :title="allCollapsed ? 'Open every group to read its rules.' : 'Fold every group shut to its heading.'"
      @click="toggleAll"
    >
      {{ allCollapsed ? 'Expand all' : 'Collapse all' }}
    </button>
    <SkeletonRows
      v-if="guidanceStatus === 'idle' || (guidanceStatus === 'loading' && groups.length === 0)"
      :count="2"
      label="Reading the guidance agents are given"
    />
    <p
      v-else-if="guidanceStatus === 'failed'"
      role="alert"
      :class="ui.alert()"
    >
      The guidance could not be read: {{ guidanceFailure }}
    </p>
    <p
      v-else-if="guidanceEntries.length === 0"
      :class="ui.empty()"
    >
      No guidance yet. Write some above.
    </p>
    <p
      v-else-if="groups.length === 0"
      :class="ui.empty()"
    >
      No rule applies there yet.
    </p>
    <template v-else>
      <p
        v-if="removeFailure"
        role="alert"
        :class="ui.alert()"
      >
        {{ removeFailure }}
      </p>
      <ul
        aria-label="Guidance by tag"
        :class="ui.index()"
      >
        <li
          v-for="s in sections"
          :key="s.key"
          :data-guidance-section="s.key"
        >
          <h3 :class="ui.sectionHeading()">{{ s.title }}</h3>
          <p :class="ui.hint()">{{ s.hint }}</p>
          <ul
            :aria-label="s.title"
            :class="ui.index()"
          >
            <li
              v-for="g in s.groups"
              :key="g.tag"
              :data-guidance-tag="g.tag"
            >
              <details
                :class="ui.group({ topic: !scopeLabel(g.tag) })"
                :open="!collapsed.has(g.tag)"
                @toggle="toggleGroup(g.tag, ($event.target as HTMLDetailsElement).open)"
              >
                <summary :class="ui.summary()">
                  <span :class="ui.summaryHead()">
                    <span
                      v-if="!scopeLabel(g.tag)"
                      :class="ui.tagKind()"
                    >Topic</span>
                    <span :class="ui.tagName({ scope: !!scopeLabel(g.tag) })">{{ groupLabel(g.tag) }}</span>
                    <span :class="ui.count()">{{ g.entries.length }} {{ g.entries.length === 1 ? 'rule' : 'rules' }}</span>
                  </span>
                  <span
                    :class="ui.description()"
                    data-guidance-hint
                  >{{ groupHint(g.tag) }}</span>
                </summary>
                <div :class="ui.tagTools()">
                  <form
                    v-if="tagAction?.tag === g.tag && tagAction.kind === 'rename'"
                    :class="ui.editPart()"
                    :aria-label="`Rename ${g.tag}`"
                    @submit.prevent="renameTag(g.tag)"
                  >
                    <label
                      :for="`guidance-rename-${g.tag}`"
                      :class="ui.fieldLabel()"
                      >New topic name</label
                    >
                    <input
                      :id="`guidance-rename-${g.tag}`"
                      v-model="renameTo"
                      :class="ui.field()"
                      title="Lowercase words joined by hyphens, no “/”. An existing tag merges the rules into it."
                    >
                    <p
                      v-if="tagFailure"
                      role="alert"
                      :class="ui.alert()"
                    >
                      {{ tagFailure }}
                    </p>
                    <div :class="ui.actions()">
                      <button
                        type="submit"
                        :class="ui.save()"
                        :disabled="tagSaving || renameTo.trim() === ''"
                        :aria-busy="tagSaving"
                        :title="`Move all ${g.entries.length} rules under “${g.tag}” to the new name`"
                      >
                        Rename
                      </button>
                      <button
                        type="button"
                        :class="ui.keep()"
                        :disabled="tagSaving"
                        title="Close without renaming"
                        @click="closeTagAction"
                      >
                        Cancel
                      </button>
                    </div>
                  </form>
                  <form
                    v-else-if="tagAction?.tag === g.tag && tagAction.kind === 'add'"
                    :class="ui.editPart()"
                    :aria-label="`Add a rule under ${g.tag}`"
                    @submit.prevent="addRule(g.tag)"
                  >
                    <label
                      :for="`guidance-new-title-${g.tag}`"
                      :class="ui.fieldLabel()"
                      >New rule title</label
                    >
                    <input
                      :id="`guidance-new-title-${g.tag}`"
                      v-model="newTitle"
                      :class="ui.field()"
                      title="One short declarative line, 100 characters at most."
                    >
                    <label
                      :for="`guidance-new-rule-${g.tag}`"
                      :class="ui.fieldLabel()"
                      >New rule</label
                    >
                    <textarea
                      :id="`guidance-new-rule-${g.tag}`"
                      v-model="newRule"
                      :class="ui.field()"
                      title="What to do and when it applies."
                      rows="3"
                    />
                    <label
                      :for="`guidance-new-brief-${g.tag}`"
                      :class="ui.fieldLabel()"
                      >Brief line</label
                    >
                    <input
                      :id="`guidance-new-brief-${g.tag}`"
                      v-model="newBrief"
                      :class="ui.field()"
                      title="One line: what to do. Every worker's brief shows the title and this line, never the rest."
                    >
                    <p
                      v-if="tagFailure"
                      role="alert"
                      :class="ui.alert()"
                    >
                      {{ tagFailure }}
                    </p>
                    <div :class="ui.actions()">
                      <button
                        type="submit"
                        :class="ui.save()"
                        :disabled="tagSaving || newTitle.trim() === '' || newBrief.trim() === ''"
                        :aria-busy="tagSaving"
                        :title="`File this rule under “${g.tag}” as written. No agent re-files it.`"
                      >
                        Add rule
                      </button>
                      <button
                        type="button"
                        :class="ui.keep()"
                        :disabled="tagSaving"
                        title="Close without adding"
                        @click="closeTagAction"
                      >
                        Cancel
                      </button>
                    </div>
                  </form>
                  <div
                    v-else
                    :class="ui.actions()"
                  >
                    <button
                      v-if="!scopeLabel(g.tag)"
                      type="button"
                      :class="ui.edit()"
                      :title="`Rename “${g.tag}”: every rule under it moves to the new name`"
                      @click="openTagAction(g.tag, 'rename')"
                    >
                      Rename topic
                    </button>
                    <button
                      type="button"
                      :class="ui.edit()"
                      :title="`Write a rule of your own under “${g.tag}”`"
                      @click="openTagAction(g.tag, 'add')"
                    >
                      Add rule
                    </button>
                  </div>
                </div>
                <ul
                  :aria-label="`Rules under ${g.tag}`"
                  :class="ui.entries()"
                >
                  <li
                    v-for="e in g.entries"
                    :key="e.id"
                    :class="ui.entry()"
                    :data-guidance-id="e.id"
                  >
                    <div :class="ui.entryHead()">
                      <span :class="ui.entryTitle()">{{ entryTitle(e) }}</span>
                      <span :class="ui.entryId()">{{ e.id }}</span>
                    </div>
                    <div :class="ui.entryTags()">
                      <span
                        :class="ui.toldLabel()"
                        aria-hidden="true"
                      >Told</span>
                      <ul
                        :aria-label="`When agents are told ${entryTitle(e)}`"
                        :class="ui.entryTags()"
                      >
                        <li
                          v-for="s in entryScopes(e)"
                          :key="s.tag"
                          :class="ui.scope()"
                          :title="s.hint"
                          :data-guidance-scope="s.tag"
                        >
                          {{ s.label }}
                        </li>
                        <li
                          v-for="t in subjectTags(e.tags)"
                          :key="t"
                          :class="ui.tag()"
                          :title="groupHint(t)"
                          data-guidance-scope="topic"
                        >
                          on topic {{ t }}
                        </li>
                      </ul>
                    </div>
                    <p
                      v-if="entryBody(e)"
                      :class="ui.entryBody()"
                    >
                      {{ entryBody(e) }}
                    </p>
                    <div
                      v-if="editing === `${g.tag} ${e.id}`"
                      :class="ui.editor()"
                    >
                      <section
                        v-if="e.source"
                        :class="ui.editPart()"
                        :aria-label="`Original guidance for ${entryTitle(e)}`"
                      >
                        <label
                          :for="`guidance-words-${e.id}`"
                          :class="ui.fieldLabel()"
                          >Your original words</label
                        >
                        <textarea
                          :id="`guidance-words-${e.id}`"
                          v-model="editWords"
                          :class="ui.field()"
                          title="The guidance you wrote. Change it and regenerate to have an agent file it again."
                          rows="3"
                        />
                        <p :class="ui.hint()">Regenerating removes these rules and an agent splits your adjusted words again:</p>
                        <ul
                          aria-label="Rules from this guidance"
                          :class="ui.siblingList()"
                        >
                          <li
                            v-for="other in siblings(e)"
                            :key="other.id"
                          >
                            {{ entryTitle(other) }}
                          </li>
                        </ul>
                        <button
                          type="button"
                          :class="ui.save()"
                          :disabled="saving || editWords.trim() === ''"
                          :aria-busy="saving"
                          title="Remove every rule above and send your adjusted words to an agent to file again"
                          @click="regenerate(e)"
                        >
                          Regenerate
                        </button>
                      </section>
                      <form
                        :class="ui.editPart()"
                        :aria-label="`Edit ${entryTitle(e)}`"
                        @submit.prevent="saveEntry(e)"
                      >
                        <label
                          :for="`guidance-tags-${e.id}`"
                          :class="ui.fieldLabel()"
                          >Topics, comma-separated</label
                        >
                        <input
                          :id="`guidance-tags-${e.id}`"
                          v-model="editTags"
                          :class="ui.field()"
                          title="Workers whose task carries one of these topics are told this rule."
                        >
                        <p :class="ui.hint()">
                          Workers on a task with any of these topics are told this rule. Leave empty to use only the boxes
                          below.
                        </p>
                        <fieldset :class="ui.scopePicker()">
                          <legend :class="ui.scopeLegend()">When agents are told</legend>
                          <label
                            v-for="s in GUIDANCE_SCOPES"
                            :key="s.tag"
                            :class="ui.scopeOption()"
                            :title="s.hint"
                          >
                            <input
                              v-model="editScope"
                              type="checkbox"
                              :value="s.tag"
                              :title="s.hint"
                            >
                            {{ s.label }}
                          </label>
                        </fieldset>
                        <label
                          :for="`guidance-title-${e.id}`"
                          :class="ui.fieldLabel()"
                          >Title</label
                        >
                        <input
                          :id="`guidance-title-${e.id}`"
                          v-model="editTitle"
                          :class="ui.field()"
                          title="One short declarative line, 100 characters at most."
                        >
                        <label
                          :for="`guidance-rule-${e.id}`"
                          :class="ui.fieldLabel()"
                          >Rule</label
                        >
                        <textarea
                          :id="`guidance-rule-${e.id}`"
                          v-model="editRule"
                          :class="ui.field()"
                          title="What to do and when it applies."
                          rows="3"
                        />
                        <label
                          :for="`guidance-brief-${e.id}`"
                          :class="ui.fieldLabel()"
                          >Brief line</label
                        >
                        <input
                          :id="`guidance-brief-${e.id}`"
                          v-model="editBrief"
                          :class="ui.field()"
                          title="One line: what to do. Every worker's brief shows the title and this line, never the rest."
                        >
                        <p
                          v-if="editFailure"
                          role="alert"
                          :class="ui.alert()"
                        >
                          {{ editFailure }}
                        </p>
                        <div :class="ui.actions()">
                          <button
                            type="submit"
                            :class="ui.save()"
                            :disabled="saving"
                            :aria-busy="saving"
                            title="Save this rule as written. No agent re-files it."
                          >
                            Save
                          </button>
                          <button
                            type="button"
                            :class="ui.keep()"
                            :disabled="saving"
                            title="Close without saving"
                            @click="stopEdit"
                          >
                            Cancel
                          </button>
                        </div>
                      </form>
                    </div>
                    <div
                      v-else
                      :class="ui.actions()"
                    >
                      <template v-if="confirming === `${g.tag} ${e.id}`">
                        <button
                          type="button"
                          :class="ui.remove()"
                          :disabled="removing === e.id"
                          :aria-busy="removing === e.id"
                          :title="`Remove “${entryTitle(e)}” now. No worker is briefed with it after this.`"
                          @click="remove(e.id)"
                        >
                          {{ removing === e.id ? 'Removing…' : 'Remove for good' }}
                        </button>
                        <button
                          type="button"
                          :class="ui.keep()"
                          :disabled="removing === e.id"
                          title="Keep this rule"
                          @click="confirming = null"
                        >
                          Keep
                        </button>
                      </template>
                      <template v-else>
                        <button
                          type="button"
                          :class="ui.edit()"
                          :title="e.source ? `Edit “${entryTitle(e)}”, or adjust the guidance it came from` : `Edit “${entryTitle(e)}”`"
                          @click="startEdit(`${g.tag} ${e.id}`, e)"
                        >
                          Edit
                        </button>
                        <button
                          type="button"
                          :class="ui.remove()"
                          :title="`Remove “${entryTitle(e)}” from ${e.tags.join(', ')}. Asks once more before it goes.`"
                          @click="confirming = `${g.tag} ${e.id}`"
                        >
                          Remove
                        </button>
                      </template>
                    </div>
                  </li>
                </ul>
              </details>
            </li>
          </ul>
        </li>
      </ul>
    </template>
  </section>
</template>
