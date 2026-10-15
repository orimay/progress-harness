/**
 * HOW LONG A COLD START MAY TAKE BEFORE THE BOARD SAYS ANYTHING IS WRONG. At window start the
 * whole extension host stalls with every other extension: real-window first frames landed at
 * +28 s and +35 s (harness.log, 2026-10-14), so the old 12 s budget turned every normal start into
 * a red "tracker did not answer" banner and an `offline` pill (user ruling q1z2ezb). Until these
 * run out the board stays in its "reading" state; a read that actually fails still reports at once.
 */
export const HOST_BOOT_BUDGET_MS = 60_000;

/** The webview's own alarm for a host that sent nothing at all — later than the host's budget, so
 *  the host's reason is what the reader sees when there is one. */
export const WEBVIEW_BOOT_STALL_MS = HOST_BOOT_BUDGET_MS + 5_000;
