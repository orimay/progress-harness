<script setup lang="ts">
  import { tv } from 'tailwind-variants';
  import { computed, nextTick, ref } from 'vue';
  import type { FolderTab, TrackerRootOption, WebviewIntent } from '../../shared/protocol.ts';
  import { busySubject, controlKey, isBusy } from '../in-flight';
  import { STATUS_DOT, STATUS_PILL } from '../status-palette';
  import { rootIntent, rootOptions } from '../useBoard';

  /**
   * THE OPEN FOLDERS, AS TABS — one per folder this window keeps running, the active one being the
   * folder every section below is showing.
   *
   * Presentation only: which tabs exist, their order, names and status all come from the host
   * (`folder-tabs.ts`), and every action here is one intent. Switching is instant because the
   * folder being left keeps running — the host repaints the one switched to from its live session.
   * Until that repaint lands, the tab clicked shows as the open one, with a spinner for its dot.
   *
   * Keyboard: the ARIA tablist pattern with manual activation — arrows / Home / End move focus,
   * Enter or Space switches (switching re-points the whole board, so a stray arrow must not), F2
   * renames, Delete closes.
   *
   * A PREVIEW tab (`FolderTab.preview`) reads in italics, as in VS Code: double-clicking it pins it.
   * Double-clicking a pinned tab renames it.
   *
   * The + button opens the OS folder dialog — or, when a folder near this one holds a `.guide` and
   * is not a tab yet (`roots`), a menu offering those first and the dialog last.
   */
  const props = defineProps<{
    tabs: FolderTab[];
    roots?: TrackerRootOption[];
    send: (i: WebviewIntent) => void;
  }>();

  const closable = computed(() => props.tabs.length > 1);

  const idOf = (root: string) => root.replace(/[^\w-]/g, '_');
  const tabId = (root: string) => `folder-tab-${idOf(root)}`;
  const inputId = (root: string) => `folder-tab-rename-${idOf(root)}`;

  const focusTab = (index: number) => {
    const count = props.tabs.length;
    const tab = props.tabs[(index + count) % count];
    if (tab) document.getElementById(tabId(tab.root))?.focus();
  };

  /** The folder clicked whose switch the host has not answered yet, when it is one of the tabs. */
  const pending = computed(() => {
    const dir = busySubject('setTrackerRoot');
    return props.tabs.some(t => t.root === dir) ? dir : null;
  });
  /** Active as PAINTED: the click shows at once, not when the host's frame arrives. */
  const isActive = (tab: FolderTab) => (pending.value ? tab.root === pending.value : tab.active);

  const activate = (tab: FolderTab) => {
    if (!isActive(tab)) props.send({ type: 'setTrackerRoot', dir: tab.root });
  };

  const close = (tab: FolderTab) => {
    if (closable.value) props.send({ type: 'closeFolderTab', root: tab.root });
  };

  const add = () => props.send({ type: 'addFolderTab' });

  const onTabDblclick = (tab: FolderTab) => {
    if (tab.preview) props.send({ type: 'pinFolderTab', root: tab.root });
    else void startRename(tab);
  };

  const opening = (dir: string) => isBusy(controlKey('setTrackerRoot', dir));
  const switching = (tab: FolderTab) => opening(tab.root);
  const closing = (tab: FolderTab) => isBusy(controlKey('closeFolderTab', tab.root));
  /** Busy until the OS folder dialog is answered — a second press would open a second dialog. */
  const adding = computed(() => isBusy(controlKey('addFolderTab')));

  // ── + menu ────────────────────────────────────────────────────────────────────────────────────
  const ADD_ID = 'folder-tab-add';
  const MENU_ID = 'folder-tab-add-menu';
  const suggestions = computed(() => rootOptions(props.roots ?? [], props.tabs));
  /** Where the menu opens, or null when closed. Fixed-positioned for the same reason as the
   *  tooltip: the tab list scrolls sideways and would clip it. Right-aligned to the +, which is
   *  pinned at the window's right edge. */
  const menu = ref<null | { top: number; right: number }>(null);

  const menuItems = () =>
    Array.from(document.querySelectorAll<HTMLElement>(`#${MENU_ID} [role="menuitem"]`));

  const closeMenu = (refocus: boolean) => {
    menu.value = null;
    if (refocus) document.getElementById(ADD_ID)?.focus();
  };

  const onAddClick = async (ev: MouseEvent) => {
    if (menu.value) return closeMenu(false);
    if (!suggestions.value.length) return add();
    const r = (ev.currentTarget as Element).getBoundingClientRect();
    menu.value = { top: r.bottom + 4, right: document.documentElement.clientWidth - r.right };
    await nextTick();
    menuItems()[0]?.focus();
  };

  const pick = (dir: string) => {
    closeMenu(true);
    const intent = rootIntent(props.tabs.find(t => t.active)?.root, dir);
    if (intent) props.send(intent);
  };

  const openDialog = () => {
    closeMenu(true);
    add();
  };

  const onMenuKeydown = (ev: KeyboardEvent) => {
    const items = menuItems();
    const at = items.indexOf(document.activeElement as HTMLElement);
    const moves: Record<string, number> = {
      ArrowDown: at + 1,
      ArrowUp: at - 1,
      Home: 0,
      End: items.length - 1,
    };
    if (ev.key in moves) {
      ev.preventDefault();
      items[(moves[ev.key] + items.length) % items.length]?.focus();
    } else if (ev.key === 'Escape') {
      ev.preventDefault();
      closeMenu(true);
    } else if (ev.key === 'Tab') {
      closeMenu(false);
    }
  };

  /** Focus leaving the menu for anything that is not one of its items closes it. */
  const onMenuFocusOut = (ev: FocusEvent) => {
    const next = ev.relatedTarget as Element | null;
    if (!next?.closest(`#${MENU_ID}, #${ADD_ID}`)) closeMenu(false);
  };

  /** A middle-click anywhere on the strip that is not a tab or a button opens a folder. */
  const onStripAuxClick = (ev: MouseEvent) => {
    if (ev.button !== 1) return;
    if ((ev.target as Element).closest('button, input')) return;
    add();
  };

  const onTabAuxClick = (ev: MouseEvent, tab: FolderTab) => {
    if (ev.button === 1) close(tab);
  };

  const onTabKeydown = (ev: KeyboardEvent, index: number) => {
    const tab = props.tabs[index];
    const moves: Record<string, number> = {
      ArrowRight: index + 1,
      ArrowLeft: index - 1,
      Home: 0,
      End: props.tabs.length - 1,
    };
    if (ev.key in moves) {
      ev.preventDefault();
      focusTab(moves[ev.key]);
    } else if (ev.key === 'F2') {
      ev.preventDefault();
      startRename(tab);
    } else if (ev.key === 'Delete') {
      ev.preventDefault();
      close(tab);
    }
  };

  // ── Rename ────────────────────────────────────────────────────────────────────────────────────
  /** The root of the tab being renamed, or null. Cleared BEFORE the input goes, so the blur its
   *  removal fires cannot save what Escape just cancelled. */
  const renaming = ref<null | string>(null);
  const draft = ref('');

  const startRename = async (tab: FolderTab) => {
    renaming.value = tab.root;
    draft.value = tab.name;
    await nextTick();
    const input = document.getElementById(inputId(tab.root)) as HTMLInputElement | null;
    input?.focus();
    input?.select();
  };

  const finishRename = async (tab: FolderTab, save: boolean) => {
    if (renaming.value !== tab.root) return;
    renaming.value = null;
    const name = draft.value.trim();
    // Blank is a real edit on a renamed tab: the host resets it to the folder's own name.
    if (save && name !== tab.name && (name || tab.renamed))
      props.send({ type: 'renameFolderTab', root: tab.root, name });
    await nextTick();
    document.getElementById(tabId(tab.root))?.focus();
  };

  // ── Tooltip ───────────────────────────────────────────────────────────────────────────────────
  // ONE floating tooltip, fixed-positioned: the tab list scrolls sideways, and an absolutely placed
  // tooltip inside a scroller is clipped by it. Shown on hover AND on keyboard focus, which a
  // native `title` is not.
  const TIP_ID = 'folder-tab-tip';
  const tip = ref<null | { root: string; top: number; left: number }>(null);
  /** Looked up, not kept: a snapshot landing while it is up updates what it says. */
  const tipTab = computed(() => props.tabs.find(t => t.root === tip.value?.root));

  const showTip = (ev: Event, tab: FolderTab) => {
    const r = (ev.currentTarget as Element).getBoundingClientRect();
    tip.value = { root: tab.root, top: r.bottom + 4, left: r.left };
  };
  const hideTip = () => {
    tip.value = null;
  };

  /** What the tab's status says in words — the dot and badge are only its picture. */
  const statusText = (tab: FolderTab): string => {
    const parts = [tab.working ? 'agent working' : 'no agent working'];
    if (tab.state === 'paused' || tab.state === 'stopped') parts.unshift(tab.state);
    if (tab.flow)
      parts.push(`${tab.flow.open} open, ${tab.flow.active} active, ${tab.flow.validating} validating`);
    if (tab.supervised) parts.push('under supervision');
    if (tab.blocked) parts.push(`lanes not starting: ${tab.blocked}`);
    if (tab.preview) parts.push('preview — double-click to pin');
    if (tab.questions) parts.push(`${tab.questions} open question${tab.questions > 1 ? 's' : ''}`);
    if (tab.answers) parts.push(`${tab.answers} answer${tab.answers > 1 ? 's' : ''} ready`);
    return parts.join(', ');
  };

  const uiFn = tv({
    slots: {
      // Only the tabs scroll: the + stays pinned at the strip's right end however many are open.
      strip: 'flex items-end gap-1 px-2 border-b border-zinc-800/70',
      list: 'flex items-end gap-1 min-w-0 px-0.5 pt-2 overflow-x-auto',
      item: 'group flex items-center shrink-0 rounded-t-lg border border-b-0 max-w-[16rem]',
      tab: 'flex items-center gap-1.5 min-w-0 pl-3 pr-2 py-1.5 text-[13px] font-medium outline-none focus-visible:ring-2 focus-visible:ring-sky-400 rounded-t-lg',
      name: 'truncate',
      // SHAPE, not only colour: working is a filled dot, idle a hollow ring. A lane under
      // supervision paints it violet, as that lane's own dot does — whether its worker still runs.
      dot: 'size-2 shrink-0 rounded-full',
      spinner: 'size-3 shrink-0 animate-spin text-sky-300',
      badge: `rounded-full border px-1.5 text-[10px] leading-4 font-semibold ${STATUS_PILL.question}`,
      input:
        'w-40 mx-1 my-1 rounded border border-sky-500 bg-zinc-900 px-1.5 py-0.5 text-[13px] text-zinc-100 outline-none',
      close:
        'mr-1 size-5 shrink-0 grid place-items-center rounded text-zinc-400 hover:text-zinc-100 hover:bg-zinc-700',
      add: 'mb-1 size-7 shrink-0 grid place-items-center rounded-lg text-zinc-400 hover:text-zinc-100 hover:bg-zinc-800 text-base',
      menu: 'fixed z-30 min-w-[16rem] max-w-[min(32rem,90vw)] rounded-md border border-zinc-700 bg-zinc-900 py-1 shadow-lg',
      menuHeading: 'px-3 pt-1 pb-1.5 text-[11px] text-zinc-400',
      menuItem:
        'flex w-full flex-col items-start gap-0.5 px-3 py-1.5 text-left outline-none hover:bg-zinc-800 focus-visible:bg-zinc-800 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-sky-400',
      menuLabel: 'flex items-center gap-2 text-[13px] text-zinc-100',
      menuWhere: 'rounded-full border border-zinc-700 px-1.5 text-[10px] leading-4 text-zinc-300',
      menuDetail: 'max-w-full truncate text-[11px] text-zinc-400',
      menuSeparator: 'my-1 border-t border-zinc-800',
      tooltip:
        'fixed z-30 max-w-[min(40rem,90vw)] rounded-md border border-zinc-700 bg-zinc-900 px-2 py-1 text-[11px] text-zinc-200 shadow-lg break-all pointer-events-none',
      tipStatus: 'block text-zinc-400',
    },
    variants: {
      active: {
        true: { item: 'bg-zinc-800 border-zinc-700 text-white' },
        false: { item: 'border-transparent text-zinc-400 hover:bg-zinc-900 hover:text-zinc-200' },
      },
      preview: {
        true: { name: 'italic' },
      },
      working: {
        true: { dot: STATUS_DOT.active },
        false: { dot: 'border border-zinc-450' },
      },
      supervised: {
        true: { dot: STATUS_DOT.supervised },
      },
      // Paused blue, stopped red: the folder's own switch outranks what its last worker is doing.
      state: {
        running: {},
        paused: { dot: `border-0 ${STATUS_DOT.open}` },
        stopped: { dot: `border-0 ${STATUS_DOT.fault}` },
      },
    },
    compoundVariants: [{ working: false, supervised: true, class: { dot: 'border-0' } }],
    defaultVariants: {
      active: false,
      preview: false,
      working: false,
      supervised: false,
      state: 'running',
    },
  });

  const ui = uiFn();
</script>

<template>
  <div
    :class="ui.strip()"
    @auxclick="onStripAuxClick"
    @mousedown.middle.prevent
  >
    <div
      role="tablist"
      aria-label="Open folders"
      :class="ui.list()"
    >
      <div
        v-for="(tab, i) in tabs"
        :key="tab.root"
        :class="ui.item({ active: isActive(tab) })"
      >
        <input
          v-if="renaming === tab.root"
          :id="inputId(tab.root)"
          v-model="draft"
          :class="ui.input()"
          :aria-label="`Rename tab ${tab.name} — Enter saves, Escape cancels, blank resets to the folder's name`"
          @keydown.enter.prevent="finishRename(tab, true)"
          @keydown.esc.prevent="finishRename(tab, false)"
          @blur="finishRename(tab, true)"
        />
        <button
          v-else
          :id="tabId(tab.root)"
          type="button"
          role="tab"
          :class="ui.tab()"
          :aria-selected="isActive(tab)"
          :aria-label="`${tab.name} — ${statusText(tab)}`"
          :aria-busy="switching(tab)"
          :tabindex="isActive(tab) ? 0 : -1"
          :aria-describedby="tip?.root === tab.root ? TIP_ID : undefined"
          @click="activate(tab)"
          @dblclick="onTabDblclick(tab)"
          @auxclick.stop="onTabAuxClick($event, tab)"
          @keydown="onTabKeydown($event, i)"
          @mouseenter="showTip($event, tab)"
          @mouseleave="hideTip"
          @focus="showTip($event, tab)"
          @blur="hideTip"
        >
          <svg
            v-if="switching(tab)"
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
            />
            <path
              class="opacity-75"
              fill="currentColor"
              d="M4 12a8 8 0 0 1 8-8V0C5.373 0 0 5.373 0 12h4z"
            />
          </svg>
          <span
            v-else
            :class="ui.dot({ working: tab.working, supervised: tab.supervised, state: tab.state })"
            aria-hidden="true"
          />
          <span :class="ui.name({ preview: tab.preview })">{{ tab.name }}</span>
          <span
            v-if="tab.questions"
            :class="ui.badge()"
            aria-hidden="true"
            >{{ tab.questions }}?</span
          >
          <span
            v-if="tab.blocked"
            :class="ui.badge()"
            aria-hidden="true"
            >!</span
          >
          <span
            v-if="tab.answers"
            :class="ui.badge()"
            aria-hidden="true"
            >{{ tab.answers }}↩</span
          >
        </button>
        <button
          v-if="closable && renaming !== tab.root"
          type="button"
          tabindex="-1"
          :class="ui.close()"
          :aria-label="`Close ${tab.name}`"
          :disabled="closing(tab)"
          :aria-busy="closing(tab)"
          :title="`Close ${tab.name} — its lanes stop; a worker already running there finishes on its own`"
          @click="close(tab)"
        >
          ×
        </button>
      </div>
    </div>

    <button
      type="button"
      :class="ui.add()"
      :id="ADD_ID"
      aria-label="Add folder"
      :aria-haspopup="suggestions.length ? 'menu' : undefined"
      :aria-expanded="suggestions.length ? menu !== null : undefined"
      :aria-controls="menu ? MENU_ID : undefined"
      :disabled="adding"
      :aria-busy="adding"
      :title="
        suggestions.length
          ? 'Add a folder as a tab — pick a nearby folder that already has a tracker, or open any folder. Middle-click the empty strip opens the folder dialog.'
          : 'Add a folder as a tab — its .guide is imported, or created if it has none. Middle-click the empty strip does the same.'
      "
      @click="onAddClick"
    >
      +
    </button>

    <div
      v-if="menu"
      :id="MENU_ID"
      role="menu"
      aria-label="Add folder"
      :class="ui.menu()"
      :style="{ top: `${menu.top}px`, right: `${menu.right}px` }"
      @keydown="onMenuKeydown"
      @focusout="onMenuFocusOut"
    >
      <div
        :class="ui.menuHeading()"
        aria-hidden="true"
      >
        Nearby folders with a tracker
      </div>
      <button
        v-for="s in suggestions"
        :key="s.value"
        type="button"
        role="menuitem"
        tabindex="-1"
        :class="ui.menuItem()"
        :title="s.title"
        :aria-label="`${s.label} — ${s.where.label}, ${s.value}`"
        :disabled="opening(s.value)"
        :aria-busy="opening(s.value)"
        @click="pick(s.value)"
      >
        <span :class="ui.menuLabel()">
          {{ s.label }}
          <span
            :class="ui.menuWhere()"
            :title="s.where.title"
            >{{ s.where.label }}</span
          >
        </span>
        <span :class="ui.menuDetail()">{{ s.detail }}</span>
      </button>
      <div
        :class="ui.menuSeparator()"
        role="separator"
      />
      <button
        type="button"
        role="menuitem"
        tabindex="-1"
        :class="ui.menuItem()"
        title="Pick any folder in the OS dialog — its .guide is imported, or created if it has none."
        :disabled="adding"
        :aria-busy="adding"
        @click="openDialog"
      >
        <span :class="ui.menuLabel()">Open a folder…</span>
      </button>
    </div>

    <div
      v-if="tip && tipTab"
      :id="TIP_ID"
      role="tooltip"
      :class="ui.tooltip()"
      :style="{ top: `${tip.top}px`, left: `${tip.left}px` }"
    >
      {{ tipTab.root }}
      <span :class="ui.tipStatus()">{{ statusText(tipTab) }}</span>
    </div>
  </div>
</template>
