/**
 * WHAT CROSSES THE PORT MUST BE PLAIN DATA.
 *
 * `postMessage` structured-clones its argument, and a Vue reactive PROXY is not cloneable: the
 * whole send dies with `DataCloneError: [object Array] could not be cloned`, which the board then
 * shows as "Something went wrong" over a perfectly healthy tracker. USER REPORT, 2026-09-20:
 * attaching an image to a capture failed exactly this way — `attachments` is a `ref([])`, so
 * `.value` hands out a reactive array, and it went straight into the intent.
 *
 * Unwrapping at each call site is a rule nobody can keep. This is the ONE place every intent
 * passes through, so the copy is taken here: intents are JSON by definition (they are handed to
 * the extension host and from there to the tracker), so a JSON round trip loses nothing they are
 * allowed to carry, and it strips every proxy on the way.
 */
export function plain<T>(msg: T): T {
  try {
    return JSON.parse(JSON.stringify(msg)) as T;
  } catch {
    // Unserializable is a bug in the intent, not something to hide: let the port refuse it and the
    // failure reach the banner with the original message rather than an invented one.
    return msg;
  }
}
