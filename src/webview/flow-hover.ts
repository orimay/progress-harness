/**
 * THE HOVER CARD ON THE FLOW TAB: when it opens, and when it goes away.
 *
 * Kept out of the component so it can be asserted without a DOM: a card that flashes open under a
 * pointer merely crossing the graph, or vanishes the moment the pointer leaves the stop for the
 * card, is exactly the defect that makes a hover surface unusable, and neither shows in a snapshot.
 *
 * WHERE it goes is CSS (`.flow-hover-card` in `style.css`): anchored to the stop, right of it, else
 * below, else above, and never past the window.
 */

/** How long the pointer rests on a stop before its card opens — passing over one opens nothing. */
export const HOVER_OPEN_MS = 350;
/** How long the card waits after the pointer leaves before it closes — the trip from stop to card. */
export const HOVER_CLOSE_MS = 180;

/**
 * Open after a pause, close after a grace period that any re-entry cancels. The pointer leaving a
 * stop for the card crosses a gap, and a card that closed on that `mouseleave` could never be
 * reached. Once a card is open, the next stop's card replaces it at once: the reader has paused.
 */
export function hoverIntent<T>(
  onChange: (value: null | T) => void,
  openMs = HOVER_OPEN_MS,
  closeMs = HOVER_CLOSE_MS,
) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let shown = false;
  const cancel = () => {
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
  };
  const set = (value: null | T) => {
    timer = undefined;
    if (value === null && !shown) return;
    shown = value !== null;
    onChange(value);
  };
  return {
    enter(value: T) {
      cancel();
      if (shown) set(value);
      else timer = setTimeout(() => set(value), openMs);
    },
    /** The pointer came back — onto the stop or onto the card — before the close fired. */
    keep: cancel,
    leave() {
      cancel();
      if (shown) timer = setTimeout(() => set(null), closeMs);
    },
    close() {
      cancel();
      set(null);
    },
    dispose: cancel,
  };
}
