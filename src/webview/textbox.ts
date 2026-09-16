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
 * Grow a textarea to fit what is typed. The cap is the element's own CSS max-height, so a box
 * that outgrows it scrolls instead of pushing the rest of the panel off screen.
 */
export const autoGrow = (el: HTMLTextAreaElement | null) => {
  if (!el) return;
  el.style.height = 'auto';
  el.style.height = `${el.scrollHeight}px`;
};
