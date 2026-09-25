<script setup lang="ts">
  import { tv } from 'tailwind-variants';
  import { computed, onActivated, onMounted, ref, watch } from 'vue';
  import type { BoardGuidanceEntry, BoardSnapshot, WebviewIntent } from '../../shared/protocol.ts';
  import { boardReady } from '../boot';
  import { sendTracked } from '../bridge';
  import {
    entryBody,
    entryTitle,
    groupGuidance,
    guidanceEntries,
    guidanceFailure,
    guidanceStatus,
    loadGuidance,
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
  onMounted(loadGuidance);
  // Kept alive between visits: coming back re-reads, since a worker may have filed a rule since.
  onActivated(() => {
    if (guidanceStatus.value === 'loaded') loadGuidance();
  });
  watch(boardReady, ready => {
    if (ready && guidanceStatus.value !== 'loaded') loadGuidance();
  });

  /** Guidance sent from here that triage has not filed yet. */
  const pending = computed(() => (props.snapshot.inbox ?? []).filter(m => m.guidance));
  // A pending message that leaves the inbox has just been filed: read the index it went into.
  watch(
    () => pending.value.map(m => m.id),
    (now, before) => {
      if (before.some(id => !now.includes(id))) loadGuidance();
    },
  );

  const groups = computed(() => groupGuidance(guidanceEntries.value));

  const draft = ref('');
  const draftRef = ref<HTMLTextAreaElement | null>(null);
  const sending = ref(false);
  const sendFailure = ref<null | string>(null);
  const canSend = computed(() => !sending.value && draft.value.trim() !== '');

  const sendGuidance = async () => {
    if (!canSend.value) return;
    sending.value = true;
    sendFailure.value = null;
    try {
      await sendTracked({ type: 'addGuidance', text: draft.value });
      draft.value = '';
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
  const editTitle = ref('');
  const editRule = ref('');
  const editWords = ref('');
  const saving = ref(false);
  const editFailure = ref<null | string>(null);

  const startEdit = (key: string, e: BoardGuidanceEntry) => {
    editing.value = key;
    editTags.value = e.tags.join(', ');
    editTitle.value = entryTitle(e);
    editRule.value = entryBody(e);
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
      tags: editTags.value.split(',').map(t => t.trim()).filter(Boolean),
      text: `${editTitle.value.trim()}\n${editRule.value.trim()}`,
    });
  const regenerate = (e: BoardGuidanceEntry) =>
    e.source && submitEdit({ type: 'regenerateGuidance', messageId: e.source.id, text: editWords.value });

  const ui = tv({
    slots: {
      form: SURFACE.panel,
      heading: HEADING.panel,
      hint: `text-[11px] text-zinc-450 ${PROSE_MEASURE}`,
      input:
        'w-full px-3 py-1.5 rounded-lg bg-zinc-950 border border-zinc-500 text-sm resize-none overflow-y-auto',
      foot: 'flex items-center gap-2',
      submit: BTN.primary,
      alert: 'text-xs text-rose-200',
      pending: 'space-y-1.5',
      pendingItem: 'rounded-lg bg-zinc-950/50 px-3 py-2 text-xs text-zinc-300 whitespace-pre-wrap',
      pendingState: 'block text-[11px] text-zinc-450 pt-1',
      index: 'space-y-2',
      indexHeading: HEADING.panel,
      empty: 'text-xs text-zinc-450 bg-zinc-900/40 border border-zinc-800/70 rounded-xl p-3',
      group: SURFACE.panel,
      summary: 'cursor-pointer flex items-baseline gap-2 min-w-0',
      tagName: 'text-sm font-semibold text-zinc-100 font-mono shrink-0',
      count: 'text-[11px] text-zinc-400 shrink-0',
      description: 'text-xs text-zinc-400 truncate',
      entries: 'space-y-2 pt-1',
      entry: 'rounded-lg bg-zinc-950/50 px-3 py-2 space-y-1',
      entryHead: 'flex items-start gap-2',
      entryTitle: 'text-[13px] font-medium text-zinc-100 flex-1',
      entryId: 'text-[10px] font-mono text-zinc-450 shrink-0 pt-0.5',
      entryTags: 'flex flex-wrap gap-1',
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
  })();
</script>

<template>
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
      Write it the way you would say it. An agent splits it into rules, gives each a short title,
      files it under an existing tag or a new one, and every worker whose task carries that tag
      follows it.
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
      title="Every tag that carries at least one rule, with its rules. A worker reads a tag before working on its subject."
    >
      What agents are told
    </h2>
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
      v-else-if="groups.length === 0"
      :class="ui.empty()"
    >
      No guidance yet. Write some above.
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
          v-for="g in groups"
          :key="g.tag"
          :data-guidance-tag="g.tag"
        >
          <details :class="ui.group()">
            <summary :class="ui.summary()">
              <span :class="ui.tagName()">{{ g.tag }}</span>
              <span :class="ui.count()">{{ g.entries.length }} {{ g.entries.length === 1 ? 'rule' : 'rules' }}</span>
              <span :class="ui.description()">{{ entryTitle(g.entries[0]) }}</span>
            </summary>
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
                <ul
                  :aria-label="`Tags of ${entryTitle(e)}`"
                  :class="ui.entryTags()"
                >
                  <li
                    v-for="t in e.tags"
                    :key="t"
                    :class="ui.tag()"
                    :title="`Filed under “${t}”: every task carrying this tag is briefed with this rule.`"
                  >
                    {{ t }}
                  </li>
                </ul>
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
                      >Tags, comma-separated</label
                    >
                    <input
                      :id="`guidance-tags-${e.id}`"
                      v-model="editTags"
                      :class="ui.field()"
                      title="Every task carrying one of these tags is briefed with this rule."
                    >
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
    </template>
  </section>
</template>
