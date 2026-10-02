/**
 * MULTI-LINE TEXT BOXES, EVERYWHERE THE SAME.
 *
 * The user ruled (question qhj90zq on task av16v05lkh9s53os690h, verbatim): "I also want my text
 * inputs autogrow and submit on Ctrl+Enter (or Cmd+Enter on Mac), not Enter. Enter is for new
 * line". Every text box in this webview goes through here so that ruling holds in one place
 * instead of being re-decided per component.
 */

/** True on the two chords that mean "send it": Ctrl+Enter anywhere, Cmd+Enter on a Mac. */
export const isSubmitChord = (e: KeyboardEvent) =>
  e.key === 'Enter' && (e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey;

/** Mac keyboards print ⌘; everything else says Ctrl. Used for the hint the user reads. */
export const isMac = () =>
  typeof navigator !== 'undefined' && /mac/i.test(navigator.platform || navigator.userAgent || '');

/** What to call the submit chord in visible text — never guessed twice. */
export const submitChordLabel = () => (isMac() ? '⌘+Enter' : 'Ctrl+Enter');

/**
 * Grow a textarea to fit what is typed. The cap, if any, is the element's own CSS max-height, so
 * a box that outgrows it scrolls instead of pushing the rest of the panel off screen.
 *
 * `max` IS A CAP FOR A BOX STYLED `overflow-hidden`, which a CSS max-height alone would clip
 * instead of scrolling. Past it the box stays `max` tall and scrolls inside itself; below it the
 * inline overflow is cleared and the class's `overflow-hidden` holds again. The Tasks tab's capture
 * box uses it — user report, 2026-10-01: the box "grows indefinitely, occupying the whole space".
 *
 * AN EMPTY BOX IS NOT MEASURED — it is one line by definition, and measuring one is actively
 * wrong. Chromium counts the wrapped PLACEHOLDER in a textarea's `scrollHeight`, and every box
 * here sits in a flex row beside a send button that gets WIDER while the write is in flight
 * ("Add" → "Sending…"), which is exactly when the box is emptied and re-measured. Measured at a
 * 300px panel, 2026-09-22: the note box came back from a sent note at 71px instead of 34px — the
 * placeholder wrapped to three lines in the transiently narrower box — and stayed there, because
 * nothing measures it again once the button says "Add" once more. The narrower the panel, the
 * taller the empty box left standing (71px at 300, 51px at 380, correct at 500).
 *
 * Clearing the inline height rather than writing a number hands the box back to its own `rows="1"`
 * and CSS `min-height`, which is the one answer that cannot drift with the placeholder or the
 * width.
 *
 * `fitPlaceholder` MEASURES THE EMPTY BOX TOO, so a placeholder that wraps at a narrow panel is
 * shown whole instead of scrolling inside a one-line box. Only for a box that is re-measured on
 * every change of its own width — that is what puts the drift above right once the button
 * narrows back.
 */
export const autoGrow = (el: HTMLTextAreaElement | null, fitPlaceholder = false, max?: number) => {
  if (!el) return;
  if (el.value === '' && !fitPlaceholder) {
    el.style.height = '';
    el.style.overflowY = '';
    return;
  }
  el.style.height = 'auto';
  // `height` COUNTS THE BORDERS AND `scrollHeight` DOES NOT. Tailwind's preflight puts every box
  // in `box-sizing: border-box`, so an assigned `height` is measured to the outside of the border
  // while `scrollHeight` stops at the padding — writing one into the other leaves the box short by
  // exactly its two border widths. Measured in Chromium over the built CSS, 2026-09-23: the
  // capture box settled at height 252px / clientHeight 250 / scrollHeight 252, and scrolled 2px.
  // Invisible while a box had a `max-height` to scroll against; the whole defect once it does not.
  const fit = el.scrollHeight + (el.offsetHeight - el.clientHeight);
  const capped = max !== undefined && fit > max;
  el.style.height = `${capped ? max : fit}px`;
  el.style.overflowY = capped ? 'auto' : '';
};
