<script setup lang="ts">
  import { tv } from 'tailwind-variants';
  import { computed } from 'vue';
  import { BTN, HEADING, PROSE_MEASURE, SURFACE } from '../hierarchy';
  /**
   * WHICH SKILLS AND PLUGINS AGENTS GET, on claude and opencode alike. Skills are chosen per folder —
   * the one the board shows — and are on unless switched off; plugins are one set for workers,
   * triage, judges and MCP brokers, off unless switched on. A plugin's own skills follow the plugin.
   * Reload re-reads the machine.
   */
  import type { AgentExtras, WebviewIntent } from '../../shared/protocol.ts';
  import { BUSY_TITLE, controlKey, isBusy } from '../in-flight';

  const props = defineProps<{
    extras: AgentExtras;
    send: (i: WebviewIntent) => void;
  }>();

  const off = computed(() => new Set(props.extras.skillsOff));
  const on = computed(() => new Set(props.extras.pluginsOn));
  const folder = computed(() => props.extras.root.split(/[\\/]/).filter(Boolean).at(-1) ?? props.extras.root);
  /** Skills a plugin brings are listed under it, not twice. */
  const ownSkills = computed(() => {
    const fromPlugins = new Set(props.extras.plugins.flatMap(p => p.skills));
    return props.extras.skills.filter(s => !fromPlugins.has(s.name));
  });
  const UNKNOWN = 'Unknown author';
  /** Workspace skills first, then global; inside each, one group per author, unknown last. */
  const groups = computed(() =>
    (['workspace', 'global'] as const).flatMap(scope => {
      const skills = ownSkills.value.filter(s => s.scope === scope);
      if (!skills.length) return [];
      const authors = [...new Set(skills.map(s => s.author || UNKNOWN))].sort((a, b) =>
        a === UNKNOWN ? 1 : b === UNKNOWN ? -1 : a.localeCompare(b),
      );
      return [
        {
          scope,
          title: scope === 'workspace' ? `Workspace (${folder.value})` : 'Global',
          authors: authors.map(author => ({ author, skills: skills.filter(s => (s.author || UNKNOWN) === author) })),
        },
      ];
    }),
  );

  const ui = tv({
    slots: {
      panel: SURFACE.panel,
      head: 'flex items-center justify-between gap-2 flex-wrap',
      title: HEADING.panel,
      sub: 'text-[12px] font-medium text-zinc-300 mt-2',
      scope: 'text-[12px] text-zinc-300 mt-1',
      author: 'text-[11px] text-zinc-450 mt-1',
      list: 'flex flex-col gap-1.5',
      row: 'flex items-start gap-2 cursor-pointer',
      box: 'mt-0.5 accent-sky-500 disabled:cursor-progress',
      label: 'text-[13px] text-zinc-200',
      tag: 'ml-1 text-[11px] text-zinc-450',
      warn: 'ml-1 text-[11px] text-amber-300',
      hint: `block text-[11px] text-zinc-450 ${PROSE_MEASURE}`,
      helper: `text-[11px] text-zinc-450 ${PROSE_MEASURE}`,
      button: `${BTN.secondary} disabled:cursor-progress`,
    },
  })();
</script>

<template>
  <section
    :class="ui.panel()"
    aria-labelledby="agent-extras-title"
  >
    <div :class="ui.head()">
      <h2
        id="agent-extras-title"
        :class="ui.title()"
      >
        Skills and plugins
      </h2>
      <button
        :class="ui.button()"
        :disabled="extras.scanning"
        :aria-busy="extras.scanning"
        :title="
          extras.scanning
            ? BUSY_TITLE
            : 'Re-read the installed skills and plugins — use this after installing or removing one'
        "
        @click="send({ type: 'reloadExtras' })"
      >
        {{ extras.scanning ? 'Reloading…' : 'Reload plugins' }}
      </button>
    </div>
    <span :class="ui.helper()">
      Applies to workers, triage, judges and MCP agents, on claude and opencode.
      Skills are chosen per folder, plugins for all. A change reaches each agent the next time it
      starts.
    </span>

    <h3 :class="ui.sub()">Plugins (claude only)</h3>
    <span
      v-if="!extras.plugins.length"
      :class="ui.hint()"
      >{{ extras.scanning ? 'Reading…' : 'No plugins installed.' }}</span
    >
    <div :class="ui.list()">
      <label
        v-for="p in extras.plugins"
        :key="p.id"
        :class="ui.row()"
      >
        <input
          type="checkbox"
          :class="ui.box()"
          :checked="on.has(p.id)"
          :disabled="isBusy(controlKey('setPluginOn', p.id))"
          :aria-busy="isBusy(controlKey('setPluginOn', p.id))"
          :title="isBusy(controlKey('setPluginOn', p.id)) ? BUSY_TITLE : `Give every agent ${p.id}`"
          @change="
            send({
              type: 'setPluginOn',
              id: p.id,
              on: ($event.target as HTMLInputElement).checked,
            })
          "
        />
        <span>
          <span :class="ui.label()">{{ p.id }}</span>
          <span
            v-if="p.hooks"
            :class="ui.warn()"
            title="Its hooks run inside every agent's turns; a hook that blocks a turn end stalls the lane"
            >has hooks</span
          >
          <span :class="ui.hint()">{{ p.description }}</span>
          <span
            v-if="p.skills.length"
            :class="ui.hint()"
            >Skills: {{ p.skills.join(', ') }}</span
          >
        </span>
      </label>
    </div>

    <h3
      :class="ui.sub()"
      :title="extras.root"
    >
      Skills for {{ folder }}
    </h3>
    <span
      v-if="!ownSkills.length"
      :class="ui.hint()"
      >{{ extras.scanning ? 'Reading…' : 'No skills found.' }}</span
    >
    <template
      v-for="g in groups"
      :key="g.scope"
    >
      <h4 :class="ui.scope()">{{ g.title }}</h4>
      <template
        v-for="a in g.authors"
        :key="a.author"
      >
        <h5 :class="ui.author()">{{ a.author }}</h5>
        <div :class="ui.list()">
          <label
            v-for="s in a.skills"
            :key="s.name"
            :class="ui.row()"
          >
            <input
              type="checkbox"
              :class="ui.box()"
              :checked="!off.has(s.name)"
              :disabled="isBusy(controlKey('setSkillOn', s.name))"
              :aria-busy="isBusy(controlKey('setSkillOn', s.name))"
              :title="isBusy(controlKey('setSkillOn', s.name)) ? BUSY_TITLE : `Give agents in ${folder} ${s.name}`"
              @change="
                send({
                  type: 'setSkillOn',
                  root: extras.root,
                  name: s.name,
                  on: ($event.target as HTMLInputElement).checked,
                })
              "
            />
            <span>
              <span :class="ui.label()">{{ s.name }}</span>
              <span
                :class="ui.tag()"
                title="Which agent CLIs offer this skill"
                >{{ s.from.join(', ') }}</span
              >
              <span
                v-if="s.origins.length"
                :class="ui.tag()"
                title="Where claude workers get it: the CLI itself, claude.ai, the account's skills folder, or this project"
                >{{ s.origins.join(', ') }}</span
              >
              <span
                v-if="s.accounts.length"
                :class="ui.tag()"
                title="Claude accounts whose workers see it"
                >{{ s.accounts.join(', ') }}</span
              >
              <span :class="ui.hint()">{{ s.description }}</span>
            </span>
          </label>
        </div>
      </template>
    </template>
  </section>
</template>
