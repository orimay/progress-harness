import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

/**
 * THE BOARD MUST NOT NEED A WINDOW RELOAD.
 *
 * USER REPORT, 2026-09-18: "after a while the number of active tasks disappears, Tasks shows no
 * tasks. Reloading the window cures it." Two host-side halves of that, neither of which a mounted
 * component could show: the panel was built without `retainContextWhenHidden`, so VS Code tore the
 * webview down whenever another tab covered it and the reader came back without the baseline the
 * patch stream assumes; and a reader asking to (re)subscribe was answered from `lastSnapshot` with
 * no fresh read queued, so a stream that had stalled stayed stalled.
 *
 * Asserted against the source because both are arguments to VS Code APIs this suite does not run.
 */
const source = readFileSync(new URL('./index.ts', import.meta.url), 'utf8');

describe('the board survives being hidden', () => {
  it('keeps the panel webview alive while it is not the visible tab', () => {
    const options = source.slice(source.indexOf('createWebviewPanel'));
    expect(options.slice(0, options.indexOf('panel.webview'))).toContain(
      'retainContextWhenHidden: true',
    );
  });

  it('answers a boot or resubscribe with a fresh read, not only the last one', () => {
    const arm = source.slice(source.indexOf("case 'resubscribe':"));
    const body = arm.slice(0, arm.indexOf("case 'createTask'"));
    expect(body).toContain('lastSnapshot');
    expect(body).toContain('queueSnapshotPush()');
  });
});
