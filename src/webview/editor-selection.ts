/**
 * THE WINDOW'S "ATTACH MY EDITOR SELECTION" SWITCH, and what the host says is selected.
 *
 * USER, on task 1xhfpl9zv7hlwy99znyp (note dx79a93e): _"option to include editor selection is not a
 * global setting. it lives in a window, and user toggles it, if needs to pass extra context this
 * time"_. So it is a module-level ref, OFF on every load and never persisted — one switch for the
 * window, shared by every box that sends words (the capture box, the answer boxes, the add-context
 * box, a note's follow-up), so flipping it by one of them means the same thing by all of them.
 */
import { computed, ref } from 'vue';
import type { EditorSelectionView, HostMessage, SelectionFlag } from '../shared/protocol.ts';

/** The switch. Off by default. */
export const includeSelection = ref(false);

/** The host's last non-empty text-editor selection, or `null` when there is none. */
export const editorSelection = ref<EditorSelectionView | null>(null);

/** True when a send right now would carry a selection. */
export const attachingSelection = computed(
  () => includeSelection.value && editorSelection.value !== null,
);

/** Spread into a text intent: the flag while the switch is on, nothing at all while it is off. */
export function selectionFlag(): SelectionFlag {
  return attachingSelection.value ? { withSelection: true } : {};
}

/** Feed every host frame here; only `editorSelection` is taken. */
export function acceptEditorSelection(frame: HostMessage): boolean {
  if (frame.type !== 'editorSelection') return false;
  editorSelection.value = frame.selection;
  return true;
}
