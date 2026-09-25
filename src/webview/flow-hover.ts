/**
 * THE HOVER CARD ON THE FLOW TAB: where it goes, and when it goes away.
 *
 * Kept out of the component so both halves can be asserted without a DOM: a card that lands on
 * top of the stop it describes, or vanishes the moment the pointer leaves the stop for the card,
 * is exactly the defect that makes a hover surface unusable, and neither shows up in a snapshot.
 */

export interface Box {
  bottom: number;
  left: number;
  right: number;
  top: number;
}

export interface HoverPlacement {
  left: number;
  /** Set when the card hangs BELOW its anchor, or beside it. */
  top?: number;
  /** Set when the card sits ABOVE its anchor, so it grows upward away from the stop. */
  bottom?: number;
  maxHeight: number;
}

/** Room kept between the card, its stop and the edge of the window. */
export const HOVER_GAP = 8;
/** Below this much height, a spot above or below the stop is too cramped to read in. */
const MIN_STACKED_HEIGHT = 160;

const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(v, Math.max(lo, hi)));

/**
 * Beside the stop when the window has room (right first, the reading direction), otherwise below
 * it, otherwise above it — never ON it, since the stop is what the reader is pointing at. The side
 * placements start level with the stop's top and are pushed up only as far as the window needs.
 */
export function hoverPlacement(
  anchor: Box,
  viewport: { height: number; width: number },
  card: { maxHeight: number; width: number },
): HoverPlacement {
  const g = HOVER_GAP;
  const sideHeight = Math.min(card.maxHeight, viewport.height - 2 * g);
  const sideTop = clamp(anchor.top, g, viewport.height - g - sideHeight);
  if (anchor.right + g + card.width <= viewport.width - g) {
    return { left: anchor.right + g, top: sideTop, maxHeight: sideHeight };
  }
  if (anchor.left - g - card.width >= g) {
    return { left: anchor.left - g - card.width, top: sideTop, maxHeight: sideHeight };
  }
  const left = clamp(anchor.left, g, viewport.width - g - card.width);
  const below = viewport.height - anchor.bottom - 2 * g;
  const above = anchor.top - 2 * g;
  if (below >= MIN_STACKED_HEIGHT || below >= above) {
    return { left, top: anchor.bottom + g, maxHeight: Math.min(card.maxHeight, below) };
  }
  return {
    left,
    bottom: viewport.height - anchor.top + g,
    maxHeight: Math.min(card.maxHeight, above),
  };
}

/** How long the card waits after the pointer leaves before it closes — the trip from stop to card. */
export const HOVER_CLOSE_MS = 180;

/**
 * Open at once, close after a grace period that any re-entry cancels. The pointer leaving a stop
 * for the card crosses a gap, and a card that closed on that `mouseleave` could never be reached.
 */
export function hoverIntent<T>(onChange: (value: null | T) => void, closeMs = HOVER_CLOSE_MS) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const cancel = () => {
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
  };
  return {
    enter(value: T) {
      cancel();
      onChange(value);
    },
    /** The pointer came back — onto the stop or onto the card — before the close fired. */
    keep: cancel,
    leave() {
      cancel();
      timer = setTimeout(() => {
        timer = undefined;
        onChange(null);
      }, closeMs);
    },
    close() {
      cancel();
      onChange(null);
    },
    dispose: cancel,
  };
}
