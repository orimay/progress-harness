/**
 * THE TICKING NOW — one clock for the whole panel.
 *
 * Elapsed times ("this worker has been running 4m 12s") used to be computed from `Date.now()` inside
 * the render, which reads correctly ONCE and then freezes: Vue has no reason to repaint a component
 * just because time passed, so the number only moved when an unrelated snapshot happened to arrive.
 * A worker on a long task could sit at "2m" for ten minutes.
 *
 * So the current time is a REACTIVE value, advanced once a second by a single interval. Anything
 * that reads `now.value` repaints every second on its own, and there is exactly one timer in the
 * webview however many elapsed counters are on screen.
 *
 * One second is the resolution the user asked for and also the coarsest thing worth doing: the
 * counters are printed to the second, so a faster tick would repaint without changing a digit.
 */
import { ref } from 'vue';

/** Wall-clock milliseconds, re-read every second. Reading it makes a component tick with it. */
export const now = ref(Date.now());

setInterval(() => {
  now.value = Date.now();
}, 1_000);
