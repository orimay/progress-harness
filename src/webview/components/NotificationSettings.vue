<script setup lang="ts">
  import { tv } from 'tailwind-variants';
  import { HEADING, PROSE_MEASURE, SURFACE } from '../hierarchy';
  /**
   * WHICH BOARD EVENTS RAISE A VS CODE NOTIFICATION — one switch each, written straight to
   * `progressHarness.notifications.<kind>`. User, 2026-09-25: "We want to be able to specify
   * notifications, if all tasks are done, or if there are responses or if there are questions".
   */
  import type {
    NotificationKind,
    NotificationSettings,
    WebviewIntent,
  } from '../../shared/protocol.ts';
  import { BUSY_TITLE, controlKey, isBusy } from '../in-flight';

  defineProps<{
    settings: NotificationSettings;
    send: (i: WebviewIntent) => void;
  }>();

  const ROWS: { kind: NotificationKind; label: string; hint: string }[] = [
    {
      kind: 'allTasksDone',
      label: 'All open tasks are done',
      hint: 'Nothing is left to work, check or validate. Blocked, question-parked and parked tasks do not hold this back.',
    },
    {
      kind: 'responses',
      label: 'A new answer for you',
      hint: 'Something you asked was answered — it waits on the Answers tab.',
    },
    {
      kind: 'questions',
      label: 'A new question for you',
      hint: 'A task is waiting on your answer on the Questions tab.',
    },
  ];

  const ui = tv({
    slots: {
      panel: SURFACE.panel,
      title: HEADING.panel,
      list: 'flex flex-col gap-2',
      row: 'flex items-start gap-2 cursor-pointer',
      box: 'mt-0.5 accent-sky-500 disabled:cursor-progress',
      label: 'text-[13px] text-zinc-200',
      hint: `block text-[11px] text-zinc-450 ${PROSE_MEASURE}`,
    },
  })();
</script>

<template>
  <section
    :class="ui.panel()"
    aria-labelledby="notification-settings-title"
  >
    <h2
      id="notification-settings-title"
      :class="ui.title()"
    >
      Notify me when
    </h2>
    <div :class="ui.list()">
      <label
        v-for="row in ROWS"
        :key="row.kind"
        :class="ui.row()"
      >
        <input
          type="checkbox"
          :class="ui.box()"
          :checked="settings[row.kind]"
          :disabled="isBusy(controlKey('setNotification', row.kind))"
          :aria-busy="isBusy(controlKey('setNotification', row.kind))"
          :title="
            isBusy(controlKey('setNotification', row.kind))
              ? BUSY_TITLE
              : `Notify me when: ${row.label.toLowerCase()}`
          "
          @change="
            send({
              type: 'setNotification',
              kind: row.kind,
              enabled: ($event.target as HTMLInputElement).checked,
            })
          "
        />
        <span>
          <span :class="ui.label()">{{ row.label }}</span>
          <span :class="ui.hint()">{{ row.hint }}</span>
        </span>
      </label>
    </div>
  </section>
</template>
