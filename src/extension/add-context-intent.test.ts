import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * THE DASHBOARD'S "add context" BOX, end to end — source-level, because `index.ts` imports
 * `vscode` and the intent handler cannot be loaded in a unit test (same shape as
 * `capture-intent.test.ts`).
 *
 * What must hold is the `fromUser` flag. The tracker's `enrich` page tells a RUNNING worker about
 * a note only when the write demonstrably did not come from that worker, and it reads a caller
 * that names no lane as the worker itself (see `notifyRunningAgent`). The host is neither a lane
 * nor the holder: drop the flag and the user's note lands on the row while the agent already
 * executing the task never hears about it — which is the entire point of the feature. The
 * behaviour is pinned against the real page in `src/tracker/enrich-mid-flight.test.ts`; this pins
 * that the dashboard actually sends it.
 */
describe('addTaskContext intent', () => {
  const host = readFileSync(join(import.meta.dirname, 'index.ts'), 'utf8');

  it("routes the note through the enrich page, marked as the user's own write", () => {
    expect(host).toContain(
      "JSON.stringify({ page: 'enrich', task: taskId, note: words, fromUser: true })",
    );
  });

  it('is wired to the webview intent', () => {
    expect(host).toContain("case 'addTaskContext':");
    expect(host).toContain('addTaskContext(msg.taskId, msg.note, msg.attachments ?? [])');
  });

  it('is declared in the protocol the webview and host share', () => {
    const protocol = readFileSync(join(import.meta.dirname, '..', 'shared', 'protocol.ts'), 'utf8');
    expect(protocol).toMatch(
      /type: 'addTaskContext';\s+taskId: string;\s+note: string;[\s\S]*?attachments\?: CaptureAttachment\[\];/,
    );
  });

  it('is reachable from a task card, not just from the protocol', () => {
    const row = readFileSync(
      join(import.meta.dirname, '..', 'webview', 'components', 'TaskRow.vue'),
      'utf8',
    );
    expect(row).toContain("type: 'addTaskContext'");
    // The card is rendered by the Tasks tab, which must hand it the sender or the box is dead.
    const tab = readFileSync(
      join(import.meta.dirname, '..', 'webview', 'components', 'TasksTab.vue'),
      'utf8',
    );
    expect(tab).toContain(':send="props.send"');
  });
});
