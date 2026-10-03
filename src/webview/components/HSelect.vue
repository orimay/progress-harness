<script lang="ts">
  export interface HSelectBadge {
    label: string;
    /** Hover text explaining the chip (e.g. "USD per 1M tokens"). */
    title?: string;
    /** One of the built-in glyph names (`zap`, `database`, `arrowUp`, `dollar`, `sliders`) drawn
     *  small before the label. */
    icon?: string;
    /** Extra Tailwind classes for the chip (colour coding: text + border tint). */
    chipClass?: string;
  }

  export interface HSelectSubOption {
    value: string;
    label: string;
    detail?: string;
    disabled?: boolean;
  }

  export interface HSelectOption {
    value: string;
    label: string;
    detail?: string;
    disabled?: boolean;
    /** Fact chips rendered under the label instead of prose (e.g. a model's capabilities). */
    badges?: HSelectBadge[];
    /** Nested options (e.g. a model's effort levels) in a fly-out anchored BESIDE the row on
     *  hover. Native CSS anchor positioning (`position-anchor` + `anchor()` + `position-try-…`)
     *  pins it to the hovered row's edge and falls back to the other side when the viewport runs
     *  out — it never laps over the list. A row with children is a group header: hover/ArrowRight
     *  to reveal, clicks on the row itself are ignored. */
    children?: HSelectSubOption[];
  }

  const BADGE_ICONS: Record<string, string> = {
    zap: '<polyline points="13 2 3 14 12 14 11 22 21 10 12 10 13 2"/>',
    database:
      '<ellipse cx="12" cy="5" rx="9" ry="3"></ellipse><path d="M21 12c0 1.66-4 3-9 3s-9-1.34-9-3"></path><path d="M3 5v14c0 1.66 4 3 9 3s9-1.34 9-3V5"></path>',
    arrowUp:
      '<line x1="12" y1="19" x2="12" y2="5"></line><polyline points="5 12 12 5 19 12"></polyline>',
    dollar:
      '<line x1="12" y1="1" x2="12" y2="23"></line><path d="M17 5H9.5a3.5 3.5 0 0 0 0 7h5a3.5 3.5 0 0 1 0 7H6"></path>',
    sliders:
      '<line x1="4" y1="21" x2="4" y2="14"></line><line x1="4" y1="10" x2="4" y2="3"></line><line x1="12" y1="21" x2="12" y2="12"></line><line x1="12" y1="8" x2="12" y2="3"></line><line x1="20" y1="21" x2="20" y2="16"></line><line x1="20" y1="12" x2="20" y2="3"></line><line x1="1" y1="14" x2="7" y2="14"></line><line x1="9" y1="8" x2="15" y2="8"></line><line x1="17" y1="16" x2="23" y2="16"></line>',
  };
</script>

<script setup lang="ts">
  import { tv } from 'tailwind-variants';
  import { computed, nextTick, onBeforeUnmount, onMounted, ref } from 'vue';

  /**
   * A `title` written by a caller has to land ON THE CONTROL, not on the box around it: the
   * wrapper is only a positioning anchor, and an explanation attached to it is an explanation of
   * nothing. Without this, every caller's sentence sat on the wrapper div while the button itself
   * carried no purpose at all.
   */
  defineOptions({ inheritAttrs: false });

  interface Emit {
    change: [value: string];
    /** A nested child was picked: { group: the parent option's value, value: the child's value }. */
    subchange: [{ group: string; value: string }];
  }

  const props = withDefaults(
    defineProps<{
      value?: string;
      options: HSelectOption[];
      /** Child value to mark selected inside the open submenu, e.g. the bound effort level. */
      subSelected?: string;
      /** Small caption shown at the top of the fly-out (e.g. "Effort") naming what the nested rows are. */
      subTitle?: string;
      placeholder?: string;
      disabled?: boolean;
      /** Accessible name for the trigger button. The control is a `button`, so without one a
       *  screen reader announces only the selected value with no word for WHAT is being selected. */
      ariaLabel?: string;
      /** How many of the selected option's badges to show on the closed control (0 = all). */
      badgeLimit?: number;
      size?: 'lg' | 'md' | 'sm';
      width?: 'auto' | 'fluid' | 'grow' | 'lg' | 'md' | 'sm';
    }>(),
    { placeholder: 'Select…', badgeLimit: 0, size: 'md', width: 'auto' },
  );

  const emit = defineEmits<Emit>();

  // Popups are position:fixed and placed by NATIVE CSS anchor positioning — no JS geometry. Each
  // instance gets unique anchor names so several dropdowns in the document never collide.
  let uidSeq = 0;
  const uid = `hs${uidSeq++}${Math.random().toString(36).slice(2, 6)}`;
  const A_TRIG = `${uid}-t`;
  const A_PANEL = `${uid}-p`;
  const rowAnchor = (i: number): string => `${uid}-r${i}`;

  const open = ref(false);
  const hoverSub = ref<null | string>(null);
  let subTimer: null | ReturnType<typeof setTimeout> = null;
  const rootEl = ref<HTMLDivElement | null>(null);
  const triggerEl = ref<HTMLButtonElement | null>(null);
  const panelEl = ref<HTMLDivElement | null>(null);
  const subEl = ref<HTMLDivElement | null>(null);

  const selected = computed(() => props.options.find(o => o.value === props.value));
  const hoverSubOption = computed(() =>
    hoverSub.value ? props.options.find(o => o.value === hoverSub.value) : undefined,
  );

  /** Tells the anchored fly-out which row it belongs to (its `position-anchor`), plus the panel's
   *  anchor name for the custom flip fallback. */
  const subAnchorStyle = computed((): Record<string, string> | undefined => {
    if (!hoverSub.value) return undefined;
    const idx = props.options.findIndex(o => o.value === hoverSub.value);
    if (idx < 0) return undefined;
    return { '--hs-sub-anch': rowAnchor(idx), '--hs-panel-ref': A_PANEL };
  });

  // ---------- Open / close ----------
  const clearSubTimer = () => {
    if (subTimer) clearTimeout(subTimer);
    subTimer = null;
  };

  const closePanel = () => {
    open.value = false;
    hoverSub.value = null;
    clearSubTimer();
  };

  const toggle = () => {
    if (props.disabled) return;
    if (open.value) closePanel();
    else open.value = true;
  };

  // ---------- Hover submenu ----------
  const revealSub = (o: HSelectOption) => {
    clearSubTimer();
    if (!o.children?.length) return;
    hoverSub.value = o.value;
  };

  const scheduleHideSub = () => {
    clearSubTimer();
    // Generous grace: crossing the small gap between the panel edge and the fly-out must not drop
    // it before the pointer arrives; the fly-out's own mouseenter clears the timer.
    subTimer = setTimeout(() => {
      hoverSub.value = null;
    }, 200);
  };

  const hideSubNow = () => {
    clearSubTimer();
    hoverSub.value = null;
  };

  const onGlobalClick = (ev: MouseEvent) => {
    if (open.value && rootEl.value && !rootEl.value.contains(ev.target as Node)) closePanel();
  };
  const onGlobalScroll = (ev: Event) => {
    if (!open.value) return;
    // The panel and the fly-out are scroll containers: scrolling INSIDE this component is the user
    // browsing the list and must not count as the page scrolling away. Only outer scroll dismisses.
    const t = ev.target as Node | null;
    if (t && t.isConnected && rootEl.value && rootEl.value.contains(t)) return;
    closePanel();
  };
  const onDismiss = () => {
    if (open.value) closePanel();
  };

  onMounted(() => {
    document.addEventListener('mousedown', onGlobalClick);
    window.addEventListener('scroll', onGlobalScroll, true);
    window.addEventListener('resize', onDismiss);
    window.addEventListener('blur', onDismiss);
  });
  onBeforeUnmount(() => {
    document.removeEventListener('mousedown', onGlobalClick);
    window.removeEventListener('scroll', onGlobalScroll, true);
    window.removeEventListener('resize', onDismiss);
    window.removeEventListener('blur', onDismiss);
    clearSubTimer();
  });

  // ---------- Selection ----------
  /** A row WITH children is a hover-revealed group header: clicking it selects nothing. A row
   *  without children is a final destination — one click picks it. */
  const pick = (o: HSelectOption) => {
    if (o.disabled) return;
    if (o.children?.length) return;
    closePanel();
    emit('change', o.value);
  };

  const pickSub = (o: HSelectSubOption) => {
    if (o.disabled) return;
    const group = hoverSub.value;
    closePanel();
    if (group) emit('subchange', { group, value: o.value });
    triggerEl.value?.focus();
  };

  // ---------- Keyboard ----------
  const focusInPanel = (container: HTMLElement | null, delta: number) => {
    if (!container) return;
    const items = Array.from(
      container.querySelectorAll<HTMLButtonElement>('[role="option"]'),
    ).filter(el => !el.disabled);
    if (!items.length) return;
    const cur = document.activeElement;
    const i = items.indexOf(cur as HTMLButtonElement);
    const j =
      i === -1 ? (delta > 0 ? 0 : items.length - 1) : (i + delta + items.length) % items.length;
    items[j].focus();
  };

  const onButtonKey = (ev: KeyboardEvent) => {
    if (props.disabled) return;
    if (ev.key === 'ArrowDown') {
      ev.preventDefault();
      open.value = true;
      nextTick(() => focusInPanel(panelEl.value, 1));
    } else if (ev.key === 'Escape' && open.value) {
      closePanel();
    }
  };

  const optionByIndex = (idx: number): HSelectOption | undefined => props.options[idx];

  /** Collapse the fly-out back to its header row and focus it; true when there was one open. */
  const collapseSub = (): boolean => {
    const was = hoverSub.value;
    if (!was) return false;
    const idx = props.options.findIndex(o => o.value === was);
    hideSubNow();
    const headers = panelEl.value?.querySelectorAll<HTMLButtonElement>('[role="option"]');
    headers?.[idx]?.focus();
    return true;
  };

  /** Keyboard-open a header's fly-out and step into its first child. */
  const openSubFor = (el: HTMLElement) => {
    const idx = Array.from(panelEl.value?.querySelectorAll('[role="option"]') ?? []).indexOf(el);
    const o = optionByIndex(idx);
    if (!o?.children?.length || hoverSub.value === o.value) return;
    hoverSub.value = o.value;
    nextTick(() => {
      subEl.value?.querySelector<HTMLButtonElement>('[role="option"]')?.focus();
    });
  };

  const onPanelKey = (ev: KeyboardEvent) => {
    const el = document.activeElement as HTMLElement | null;
    if (ev.key === 'Escape') {
      ev.preventDefault();
      if (collapseSub()) return;
      closePanel();
      triggerEl.value?.focus();
    } else if (ev.key === 'ArrowDown') {
      ev.preventDefault();
      focusInPanel(panelEl.value, 1);
    } else if (ev.key === 'ArrowUp') {
      ev.preventDefault();
      focusInPanel(panelEl.value, -1);
    } else if (ev.key === 'ArrowRight' && el && panelEl.value?.contains(el)) {
      ev.preventDefault();
      openSubFor(el);
    } else if (ev.key === 'ArrowLeft' && hoverSub.value) {
      ev.preventDefault();
      collapseSub();
    }
  };

  const onSubKey = (ev: KeyboardEvent) => {
    if (ev.key === 'Escape' || ev.key === 'ArrowLeft') {
      ev.preventDefault();
      collapseSub();
    } else if (ev.key === 'ArrowDown') {
      ev.preventDefault();
      focusInPanel(subEl.value, 1);
    } else if (ev.key === 'ArrowUp') {
      ev.preventDefault();
      focusInPanel(subEl.value, -1);
    }
  };

  // ---------- Styling ----------
  const uiFn = tv({
    slots: {
      wrap: 'relative min-w-0',
      /**
       * `border-zinc-500`, not the `border-zinc-800` the CARDS use. This control's fill IS the page
       * colour, so its border is the only thing that says a control is here — WCAG 1.4.11 asks 3:1
       * of exactly that, and zinc-800 on zinc-950 measures 1.79:1. zinc-500 measures 4.12:1 on the
       * page and 3.84:1 on the lightest surface the board puts a control on. The focus ring moved
       * to zinc-100 in the same breath: it used to be zinc-500 too, which would now be the resting
       * border's own colour and so no longer read as focus.
       */
      button:
        'w-full flex items-center justify-between gap-2 rounded-lg border border-zinc-500 bg-zinc-950 transition-colors cursor-pointer ' +
        'focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-zinc-100',
      value: 'min-w-0 text-left leading-tight',
      label: 'block line-clamp-2 text-zinc-100',
      detail: 'block line-clamp-2 text-[11px] text-zinc-400',
      placeholder: 'block text-zinc-400',
      chevron: 'shrink-0 text-zinc-400 transition-transform',
      panel:
        'z-40 overflow-y-auto rounded-xl border border-zinc-500 bg-zinc-900 p-1 ' +
        'shadow-[0_12px_32px_rgb(0_0_0/0.5)]',
      option:
        'flex w-full items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-left transition-colors ' +
        'hover:bg-zinc-800/60 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-zinc-100',
      optionText: 'flex min-w-0 flex-col gap-0.5',
      optionLabel: 'block text-[13px] text-zinc-100',
      optionDetail: 'block text-[11px] text-zinc-400',
      badges: 'flex flex-wrap gap-1',
      badge:
        'inline-flex items-center gap-1 rounded px-1.5 py-px text-[10px] leading-4 text-zinc-300 bg-zinc-900 border border-zinc-800 whitespace-nowrap',
      badgeIcon: 'shrink-0 size-3',
      arrow: 'shrink-0 text-zinc-400 transition-colors',
      sub: 'z-50 overflow-y-auto rounded-xl border border-zinc-500 bg-zinc-900 p-1 shadow-[0_12px_32px_rgb(0_0_0/0.5)]',
      subTitle:
        'px-2.5 pt-1.5 pb-1 text-[10px] font-semibold uppercase tracking-wider text-zinc-400',
      subSep: 'mx-1 mb-1 border-t border-zinc-800',
      subOption:
        'flex w-full flex-col gap-0.5 rounded-lg px-2.5 py-1.5 text-left transition-colors cursor-pointer hover:bg-zinc-800/70 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-zinc-100',
      subLabel: 'block text-[13px] text-zinc-100',
      subDetail: 'block text-[11px] text-zinc-400',
    },
    variants: {
      size: {
        sm: { button: 'px-2 py-1 text-[12px]' },
        md: { button: 'px-2.5 py-1.5 text-[13px]' },
        lg: { button: 'px-3 py-2 text-[13px]' },
      },
      width: {
        auto: { wrap: 'w-auto' },
        sm: { wrap: 'w-24' },
        md: { wrap: 'w-36' },
        lg: { wrap: 'w-56' },
        /** Fills its flex row but never lets a long option collapse the control. */
        fluid: { wrap: 'min-w-[10rem] max-w-xs flex-1' },
        grow: { wrap: 'min-w-[8rem] flex-1' },
      },
      disabled: {
        true: { button: 'opacity-50 cursor-not-allowed hover:border-zinc-500' },
        false: { button: 'hover:border-zinc-400' },
      },
      state: {
        plain: {},
        selected: {
          option: 'bg-sky-500/10',
          optionLabel: 'text-sky-200',
          subOption: 'bg-sky-500/10',
          subLabel: 'text-sky-200',
        },
        disabled: {
          option: 'opacity-40 cursor-not-allowed',
          optionLabel: 'text-zinc-400',
          subOption: 'opacity-40 cursor-not-allowed',
          subLabel: 'text-zinc-400',
        },
      },
      interactive: {
        /** A final-destination row (no children): clickable, pointer. */
        pointer: { option: 'cursor-pointer' },
        /** A group header (has children): its click is ignored, so the cursor stays default. */
        none: { option: 'cursor-default' },
      },
      /** The header whose fly-out is open is highlighted so the reveal is visible. */
      openSub: {
        true: { option: 'bg-zinc-800/80', arrow: 'text-zinc-300' },
        false: {},
      },
      open: {
        true: { chevron: 'rotate-180' },
        false: {},
      },
    },
    defaultVariants: {
      size: 'md',
      width: 'auto',
      disabled: false,
      state: 'plain',
      interactive: 'pointer',
      openSub: false,
      open: false,
    },
  });

  const ui = computed(() =>
    uiFn({ size: props.size, width: props.width, disabled: props.disabled, open: open.value }),
  );
</script>

<template>
  <div
    ref="rootEl"
    :class="ui.wrap()"
  >
    <button
      ref="triggerEl"
      v-bind="$attrs"
      type="button"
      :class="[ui.button(), 'hs-trigger-anch']"
      :style="{ '--hs-trig': A_TRIG }"
      :disabled="disabled"
      aria-haspopup="listbox"
      :aria-expanded="open"
      :aria-label="ariaLabel"
      @click="toggle"
      @keydown="onButtonKey"
    >
      <span :class="ui.value()">
        <template v-if="selected">
          <span :class="ui.label()">{{ selected.label }}</span>
          <template v-if="selected.badges?.length">
            <span :class="ui.badges()">
              <span
                v-for="b in selected.badges.slice(0, badgeLimit || undefined)"
                :key="b.label"
                :class="[ui.badge(), b.chipClass]"
                :title="b.title"
              >
                <svg
                  v-if="b.icon"
                  :class="ui.badgeIcon()"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  stroke-width="2"
                  stroke-linecap="round"
                  stroke-linejoin="round"
                  aria-hidden="true"
                  v-html="BADGE_ICONS[b.icon] ?? ''"
                ></svg>
                {{ b.label }}
              </span>
              <span
                v-if="badgeLimit && selected.badges.length > badgeLimit"
                :class="ui.badge()"
                title="more specs — open the list"
                >+{{ selected.badges.length - badgeLimit }}</span
              >
            </span>
          </template>
          <span
            v-else-if="selected.detail"
            :class="ui.detail()"
            >{{ selected.detail }}</span
          >
        </template>
        <span
          v-else
          :class="ui.placeholder()"
          >{{ placeholder }}</span
        >
      </span>
      <svg
        :class="ui.chevron()"
        width="12"
        height="12"
        viewBox="0 0 16 16"
        fill="none"
        aria-hidden="true"
      >
        <path
          d="M4 6l4 4 4-4"
          stroke="currentColor"
          stroke-width="1.5"
          stroke-linecap="round"
          stroke-linejoin="round"
        />
      </svg>
    </button>

    <div
      v-if="open"
      ref="panelEl"
      :class="[ui.panel(), 'hs-panel', 'hs-panel-anch']"
      :style="{ '--hs-trig': A_TRIG, '--hs-panel-anch': A_PANEL }"
      role="listbox"
      :aria-label="ariaLabel ? `${ariaLabel} — pick one` : undefined"
      @keydown="onPanelKey"
    >
      <button
        v-for="(o, i) in options"
        :key="o.value"
        type="button"
        role="option"
        :class="[
          ui.option({
            state: o.value === value ? 'selected' : o.disabled ? 'disabled' : 'plain',
            interactive: o.children?.length ? 'none' : 'pointer',
            openSub: o.children?.length ? hoverSub === o.value : false,
          }),
          'hs-row-anch',
        ]"
        :style="{ '--hs-row-anch': rowAnchor(i) }"
        :aria-selected="o.value === value"
        :aria-haspopup="o.children?.length ? 'listbox' : undefined"
        :aria-expanded="o.children?.length ? hoverSub === o.value : undefined"
        :disabled="o.disabled"
        @click="pick(o)"
        @mouseenter="revealSub(o)"
        @mouseleave="scheduleHideSub"
      >
        <span :class="ui.optionText()">
          <span
            :class="
              ui.optionLabel({
                state: o.value === value ? 'selected' : o.disabled ? 'disabled' : 'plain',
              })
            "
            >{{ o.label }}</span
          >
          <span
            v-if="o.badges?.length"
            :class="ui.badges()"
          >
            <span
              v-for="b in o.badges"
              :key="b.label"
              :class="[ui.badge(), b.chipClass]"
              :title="b.title"
            >
              <svg
                v-if="b.icon"
                :class="ui.badgeIcon()"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                stroke-width="2"
                stroke-linecap="round"
                stroke-linejoin="round"
                aria-hidden="true"
                v-html="BADGE_ICONS[b.icon] ?? ''"
              ></svg>
              {{ b.label }}
            </span>
          </span>
          <span
            v-else-if="o.detail"
            :class="ui.optionDetail()"
            >{{ o.detail }}</span
          >
        </span>
        <span
          v-if="o.children?.length"
          :class="ui.arrow({ openSub: hoverSub === o.value })"
        >
          <svg
            width="12"
            height="12"
            viewBox="0 0 16 16"
            fill="none"
            aria-hidden="true"
          >
            <path
              d="M6 4l4 4-4 4"
              stroke="currentColor"
              stroke-width="1.5"
              stroke-linecap="round"
              stroke-linejoin="round"
            />
          </svg>
        </span>
      </button>
    </div>

    <div
      v-if="open && hoverSubOption"
      ref="subEl"
      :class="[ui.sub(), 'hs-sub']"
      :style="subAnchorStyle"
      role="listbox"
      :aria-label="subTitle ? `${subTitle} for ${hoverSubOption?.label}` : undefined"
      @keydown="onSubKey"
      @mouseenter="clearSubTimer"
      @mouseleave="scheduleHideSub"
    >
      <div
        v-if="subTitle"
        :class="ui.subTitle()"
      >
        {{ subTitle }}
      </div>
      <div
        v-if="subTitle"
        :class="ui.subSep()"
      ></div>
      <button
        v-for="c in hoverSubOption.children"
        :key="c.value"
        type="button"
        role="option"
        :aria-selected="c.value === subSelected"
        :disabled="c.disabled"
        :class="
          ui.subOption({
            state: c.value === subSelected ? 'selected' : c.disabled ? 'disabled' : 'plain',
          })
        "
        @click="pickSub(c)"
      >
        <span
          :class="
            ui.subLabel({
              state: c.value === subSelected ? 'selected' : c.disabled ? 'disabled' : 'plain',
            })
          "
          >{{ c.label }}</span
        >
        <span
          v-if="c.detail"
          :class="ui.subDetail()"
          >{{ c.detail }}</span
        >
      </button>
    </div>
  </div>
</template>

<style>
  /* ---- Native CSS anchor positioning (Chromium 125+; the VS Code webview uses Chromium well
     beyond that). No JS geometry: the panel hangs off its trigger, the fly-out hangs off its row,
     and browser fallbacks flip each to the opposite side when the viewport runs out. Because the
     anchor is the ROW, scrolling the panel keeps the fly-out glued to it automatically. ---- */

  /* Anchor registrations: each element names itself via a per-instance css var so multiple
     dropdowns on the board never share/collide anchor names. */
  .hs-trigger-anch {
    anchor-name: var(--hs-trig);
  }
  .hs-panel-anch {
    anchor-name: var(--hs-panel-anch);
  }
  .hs-row-anch {
    anchor-name: var(--hs-row-anch);
  }

  /* The list opens below its trigger, stretched to the trigger's width; falls back above. */
  .hs-panel {
    position-anchor: var(--hs-trig);
    inset-area: bottom;
    position-try-fallbacks: flip-block;
    margin-top: 6px;
    min-width: max(anchor-size(inline-size), 15rem);
    max-width: calc(100dvw - 0.5rem);
    max-height: min(320px, calc(100dvh - 0.5rem));
  }

  /* The fly-out hugs its row's right edge, top aligned; when the viewport runs out it flips to a
     custom try that hangs off the PANEL's left edge (--hs-panel-ref) — the one placement that can
     never lap over the menu. */
  .hs-sub {
    position-anchor: var(--hs-sub-anch);
    top: anchor(top);
    left: calc(anchor(right) + 6px);
    width: clamp(160px, 18vw, 220px);
    max-width: calc(100dvw - 0.25rem);
    max-height: min(264px, calc(100dvh - 0.25rem));
    position-try-fallbacks: --hs-sub-left;
  }
  @position-try --hs-sub-left {
    left: auto;
    right: calc(anchor(var(--hs-panel-ref) left) - 6px);
    top: anchor(top);
  }
</style>
