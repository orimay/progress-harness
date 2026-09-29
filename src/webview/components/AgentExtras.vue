<script setup lang="ts">
  import { tv } from 'tailwind-variants';
  import { computed } from 'vue';
  import { BTN, HEADING, PROSE_MEASURE, SURFACE } from '../hierarchy';
  /**
   * WHICH SKILLS AND PLUGINS EVERY AGENT GETS — one set for workers, triage, judges and MCP
   * brokers, on claude and opencode alike. Skills are on unless switched off; plugins are off unless
   * switched on. A plugin's own skills follow the plugin. Reload re-reads the machine.
   */
  import type { AgentExtras, WebviewIntent } from '../../shared/protocol.ts';
  import { BUSY_TITLE, controlKey, isBusy } from '../in-flight';

  const props = defineProps<{
    extras: AgentExtras;
    send: (i: WebviewIntent) => void;
  }>();

  const off = computed(() => new Set(props.extras.skillsOff));
  const on = computed(() => new Set(props.extras.pluginsOn));
  /** Skills a plugin brings are listed under it, not twice. */
  const ownSkills = computed(() => {
    const fromPlugins = new Set(props.extras.plugins.flatMap(p => p.skills));
    return props.extras.skills.filter(s => !fromPlugins.has(s.name));
  });

  const ui = tv({
    slots: {
      panel: SURFACE.panel,
      head: 'flex items-center justify-between gap-2 flex-wrap',
      title: HEADING.panel,
      sub: 'text-[12px] font-medium text-zinc-300 mt-2',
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
        Skills and plugins for every agent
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
      A change reaches each agent the next time it starts.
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

    <h3 :class="ui.sub()">Skills</h3>
    <span
      v-if="!ownSkills.length"
      :class="ui.hint()"
      >{{ extras.scanning ? 'Reading…' : 'No skills found.' }}</span
    >
    <div :class="ui.list()">
      <label
        v-for="s in ownSkills"
        :key="s.name"
        :class="ui.row()"
      >
        <input
          type="checkbox"
          :class="ui.box()"
          :checked="!off.has(s.name)"
          :disabled="isBusy(controlKey('setSkillOn', s.name))"
          :aria-busy="isBusy(controlKey('setSkillOn', s.name))"
          :title="isBusy(controlKey('setSkillOn', s.name)) ? BUSY_TITLE : `Give every agent ${s.name}`"
          @change="
            send({
              type: 'setSkillOn',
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
          <span :class="ui.hint()">{{ s.description }}</span>
        </span>
      </label>
    </div>
  </section>
</template>
