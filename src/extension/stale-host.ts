import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

/**
 * IS THE CODE IN MEMORY STILL THE CODE ON DISK?
 *
 * A rebuild rewrites `dist/extension.cjs`, but this extension host keeps running the copy it
 * loaded at activation until the window is reloaded. Every worker command line is assembled by
 * that in-memory copy. MEASURED on msg:4altf6ckmhenj788ahsq: a validate worker was spawned with
 * `--mcp-config` pointing at `dist/guide-mcp.cjs` — a file the change it was validating had
 * already deleted — because the host serving the spawn was still the pre-reload one. The task's
 * receipt said `User effect: RELOAD WINDOW`; nothing held the next spawn until that happened.
 *
 * So the host fingerprints its own bundle at activation and compares before each spawn. A receipt
 * is the wrong signal: it is per tracker, a reload is per window, and a webview-only change stamps
 * RELOAD without touching a single spawn argument. esbuild output is deterministic, so a rebuild
 * that changed nothing in the host keeps the hash and holds nobody.
 */

/** How often a lane held by a stale host looks again. Only a reload (a new host) or a rebuild
 *  back to the loaded code ends the hold, and neither is an event the lane receives. */
export const STALE_HOST_RECHECK_MS = 30_000;

function fingerprint(bundle: string): null | string {
  try {
    return createHash('sha256').update(readFileSync(bundle)).digest('hex');
  } catch {
    return null;
  }
}

/**
 * Fingerprint `bundle` now; the returned probe answers null while the file on disk is still the
 * one fingerprinted, and the reason the next spawn must wait once it is not. A bundle that could
 * not be read at activation is never reported stale — there is nothing to compare against.
 */
export function watchHostBundle(bundle: string): () => null | string {
  const loaded = fingerprint(bundle);
  return () => {
    if (loaded === null) return null;
    const now = fingerprint(bundle);
    if (now === loaded) return null;
    return now === null
      ? `the extension bundle this window runs was removed from disk (${bundle}) — run Developer: Reload Window before any worker starts`
      : 'the extension was rebuilt since this window loaded it — run Developer: Reload Window; a worker started now would be spawned by the old code';
  };
}
