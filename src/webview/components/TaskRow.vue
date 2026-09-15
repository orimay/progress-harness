<script setup lang="ts">
  import { tv } from 'tailwind-variants';
  import { ref } from 'vue';
  import type { BoardTask } from '../../shared/protocol.ts';
  import { renderMarkdown } from '../md';
  import { createdAtLabel, stateLabel, stateTitle, stateTone } from '../useBoard';

  const props = defineProps<{ task: BoardTask }>();

  const open = ref(false);
  const toggle = () => (open.value = !open.value);

  /** The one-liner the summary/title ends up as the collapsed heading; falls back to the full ask. */
  const titleText = (props.task.summary?.trim() || props.task.ask).trim();
  /** Show the summary as a block only when it is genuinely different from the ask — the tracker
   *  derives `summary` from `title` (`state.ask`), so they are often the same text. */
  const hasDistinctSummary = !!props.task.summary?.trim() && props.task.summary.trim() !== props.task.ask.trim();

  const uiFn = tv({
    slots: {
      pill: 'inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium border whitespace-nowrap',
      card: 'rounded-xl border border-zinc-800/70 bg-zinc-900/40 overflow-hidden',
      header: 'flex items-center gap-2 px-3 py-2 min-w-0 cursor-pointer select-none',
      chevron: 'text-[10px] text-zinc-500 w-3 text-center shrink-0',
      title: 'flex-1 min-w-0 line-clamp-2 text-[13px] font-medium text-zinc-100',
      id: 'shrink-0 text-[10px] text-zinc-600 font-mono',
      inspector: 'px-3 pb-3 pt-1 space-y-3 border-t border-zinc-800/60',
      sectionLabel: 'text-[10px] font-semibold text-zinc-500 uppercase tracking-wide mb-1',
      prose: 'md text-[13px] leading-relaxed',
      checkboxes: 'md md-checklist text-[13px]',
      meta: 'flex items-center gap-2 flex-wrap text-[11px] text-zinc-500',
      tag: 'px-2 py-0.5 rounded-full bg-zinc-800 text-zinc-300',
      footer: 'flex items-center gap-2',
      stamp: 'text-[10px] text-zinc-600',
    },
    variants: {
      tone: {
        open: { pill: 'bg-amber-500/10 text-amber-300 border-amber-500/30' },
        active: { pill: 'bg-sky-500/10 text-sky-300 border-sky-500/30' },
        done: { pill: 'bg-emerald-500/10 text-emerald-300 border-emerald-500/30' },
        blocked: { pill: 'bg-rose-500/10 text-rose-300 border-rose-500/30' },
        neutral: { pill: 'bg-zinc-500/10 text-zinc-400 border-zinc-500/30' },
      },
    },
    defaultVariants: { tone: 'neutral' },
  });

  const ui = uiFn();
</script>

<template>
  <article :class="ui.card()">
    <div
      :class="ui.header()"
      @click="toggle"
    >
      <span :class="ui.chevron()">{{ open ? '▾' : '▸' }}</span>
<span
        :class="ui.pill({ tone: stateTone(props.task.stateRaw ?? props.task.state) })"
        :title="stateTitle(props.task.stateRaw ?? props.task.state)"
        >{{ stateLabel(props.task.stateRaw ?? props.task.state) }}</span
      >
      <span
        :class="ui.title()"
        :title="titleText"
      >{{ titleText }}</span>
      <span :class="ui.id()">{{ props.task.id?.slice(0, 6) }}</span>
    </div>

    <div
      v-if="open"
      :class="ui.inspector()"
      @click.stop
    >
      <template v-if="hasDistinctSummary">
        <div>
          <div :class="ui.sectionLabel()">Summary</div>
          <div
            :class="ui.prose()"
            v-html="renderMarkdown(props.task.summary)"
          />
        </div>
      </template>

      <div>
        <div :class="ui.sectionLabel()">Task</div>
        <div
          :class="ui.prose()"
          v-html="renderMarkdown(props.task.ask)"
        />
      </div>

      <template v-if="props.task.acs?.length">
        <div>
          <div :class="ui.sectionLabel()">
            Acceptance criteria ({{ props.task.acsTotal ?? props.task.acs.length }})
          </div>
          <ul :class="ui.checkboxes()">
            <li
              v-for="(ac, i) in props.task.acs"
              :key="i"
              v-html="renderMarkdown(ac)"
            />
          </ul>
        </div>
      </template>

      <template v-if="props.task.verify">
        <div>
          <div :class="ui.sectionLabel()">Done when</div>
          <div
            :class="ui.prose()"
            v-html="renderMarkdown(props.task.verify)"
          />
        </div>
      </template>

      <template v-if="props.task.why">
        <div>
          <div :class="ui.sectionLabel()">Why</div>
          <div
            :class="ui.prose()"
            v-html="renderMarkdown(props.task.why)"
          />
        </div>
      </template>

      <div
        v-if="
          props.task.tags?.length ||
          props.task.priority ||
          props.task.linked !== undefined ||
          props.task.files !== undefined
        "
        :class="ui.meta()"
      >
        <span
          v-for="tag in props.task.tags"
          :key="tag"
          :class="ui.tag()"
          >{{ tag }}</span
        >
        <span
          v-if="props.task.priority"
          :class="ui.pill({ tone: 'open' })"
          >prio {{ props.task.priority }}</span
        >
        <span
          v-if="props.task.linked"
          :class="ui.pill({ tone: 'neutral' })"
          >linked {{ props.task.linked }}</span
        >
        <span
          v-if="props.task.files"
          :class="ui.pill({ tone: 'neutral' })"
          >{{ props.task.files }} files</span
        >
      </div>

      <div :class="ui.footer()">
        <span :class="ui.stamp()"
          >{{ createdAtLabel(props.task.createdAt) }} · {{ props.task.id }}</span
        >
      </div>
    </div>
  </article>
</template>
