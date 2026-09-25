import { ref } from 'vue';

/**
 * HAS THIS PANEL READ THE TRACKER YET?
 *
 * False from mount until the first snapshot arrives. Every control that writes something is
 * disabled while it is false, because before the first snapshot the board knows neither what is in
 * the tracker nor even which folder it is pointed at — and a write made then lands somewhere the
 * user did not choose (`createTrackerForWrite` will create `.guide/` in whatever root activation
 * happens to resolve).
 *
 * A module-level ref rather than a prop: the controls that must go quiet sit four components deep
 * in three different tabs, and threading one boolean through every one of them would touch far
 * more code than the fact deserves.
 *
 * THE ONE EXCEPTION is the tracker-root picker: it is enabled always, because switching root is
 * the fix for a board that cannot read anything.
 */
export const boardReady = ref(false);

/**
 * HAS THIS PANEL READ ITS SETTINGS YET? True from the first frame of any kind — including the one
 * the host sends before the tracker has answered (`trackerPending`). Profiles, accounts and lane
 * bindings live in VS Code settings, not the tracker, so they paint and work from here on while the
 * tracker-backed parts are still loading.
 */
export const settingsReady = ref(false);

/** Hover text for anything disabled by the above — it says what is happening, not just "no". */
export const NOT_READ_TITLE =
  'The board has not read this folder’s tracker yet. This control comes back as soon as the ' +
  'first snapshot arrives; the folder picker at the top of the Board tab works meanwhile.';

/** Title for a control: its own sentence when usable, the explanation when not. */
export function readyTitle(own: string): string {
  return boardReady.value ? own : NOT_READ_TITLE;
}
