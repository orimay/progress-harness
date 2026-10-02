import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { GuideError } from './guide.ts';
import { TaskNotFound } from './intent-failure.ts';
import { intentListener } from './intent-listener.ts';

/**
 * A FAILING INTENT IN THE PANEL USED TO BE SILENCE.
 *
 * The panel's listener caught the rejection into an empty block, so a `createTask` that threw left
 * the board showing the old state with no account of itself — the same failure in the activity-bar
 * view produced a visible line. Found while verifying task tmmhvmhc5ply524j9wp2: the discarded
 * promise is also why an end-to-end probe that awaited the listener saw an empty tracker.
 *
 * `index.ts` imports `vscode` and so is not loadable here (see `vitest.config.ts`), which is why
 * the listener is its own module: these cases drive the real thing, and the last one pins that
 * both wirings go through it.
 */
describe('intentListener', () => {
  it('reports a createTask that throws, in the line the sidebar path already produced', async () => {
    const reported: string[] = [];
    const listener = intentListener(
      () => Promise.reject(new Error('guide-cli exited 2')),
      msg => reported.push(msg),
    );

    listener({ type: 'createTask' });
    await Promise.resolve();

    expect(reported).toEqual(['intent createTask failed: guide-cli exited 2']);
  });

  it("reports a refused page by the page's reason, not its exit code", async () => {
    const reported: string[] = [];
    const listener = intentListener(
      () => Promise.reject(new GuideError('guide-cli exited 1', 1, 'STEP {}\n\nNothing moved.')),
      msg => reported.push(msg),
    );

    listener({ type: 'moveTaskToFolder' });
    await Promise.resolve();

    expect(reported).toEqual(['intent moveTaskToFolder failed: Nothing moved.']);
  });

  it('reports a non-Error throw rather than "[object Object]"', async () => {
    const reported: string[] = [];
    const listener = intentListener(
      // The string IS the case under test: a port that rejects with something that is not an
      // Error must still be reported in words.
      // oxlint-disable-next-line typescript/prefer-promise-reject-errors
      () => Promise.reject('the tracker is not running'),
      msg => reported.push(msg),
    );

    listener({ type: 'createTask' });
    await Promise.resolve();

    expect(reported).toEqual(['intent createTask failed: the tracker is not running']);
  });

  it('leaves a task the tracker no longer holds to the link that asked, off the board banner', async () => {
    // 2026-10-02: a link to a task that was gone raised the blocking "Something went wrong" banner,
    // while the Tasks tab already shows the same refusal in place of the row.
    const reported: string[] = [];
    const listener = intentListener(
      () => Promise.reject(new TaskNotFound('tskfinish007')),
      msg => reported.push(msg),
    );

    listener({ type: 'loadTask' });
    await Promise.resolve();

    expect(reported).toEqual([]);
  });

  it('says nothing when the intent lands', async () => {
    const reported: string[] = [];
    let handled: string | undefined;
    const listener = intentListener(
      (msg: { type: string }) => {
        handled = msg.type;
        return Promise.resolve();
      },
      msg => reported.push(msg),
    );

    listener({ type: 'createTask' });
    await Promise.resolve();

    expect(handled).toBe('createTask');
    expect(reported).toEqual([]);
  });

  it('is what BOTH boards wire their webview to — neither keeps a catch of its own', () => {
    const host = readFileSync(join(import.meta.dirname, 'index.ts'), 'utf8');

    expect(host).toContain('msg => handleIntent(context, webviewView.webview, msg)');
    expect(host).toContain('msg => handleIntent(context, panel!.webview, msg)');
    expect(host.match(/intentListener<WebviewIntent>\(/g)).toHaveLength(2);
    // The old shape, in both senses: the bare `void` the panel had, and any catch written inline
    // instead of going through the listener.
    expect(host).not.toContain('void handleIntent(');
  });
});
