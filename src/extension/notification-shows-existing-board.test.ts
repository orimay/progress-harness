import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

/**
 * A NOTIFICATION OPENS THE HARNESS THAT IS ALREADY THERE.
 *
 * USER REPORT, 2026-09-26: "When I get a notification, it must offer to open the existing Harness,
 * not a new one." Every notification button ran `openPanel`, which builds an editor-tab board when
 * none is open — a second board beside the sidebar one.
 *
 * Asserted against the source because the notification and panel calls are VS Code APIs this suite
 * does not run.
 */
const source = readFileSync(new URL('./index.ts', import.meta.url), 'utf8');

const body = (name: string): string => {
  const start = source.indexOf(`function ${name}(`);
  return source.slice(start, source.indexOf('\n}\n', start));
};

describe('a notification button shows the existing board', () => {
  it('reveals the open panel in place, else focuses the sidebar board, and never creates a panel', () => {
    const show = body('showHarness');
    expect(show).toContain('panel.reveal(panel.viewColumn)');
    expect(show).toContain("executeCommand('progressHarness.board.focus')");
    expect(show).not.toContain('createWebviewPanel');
    expect(show).not.toContain('openPanel');
  });

  it('routes every notification button through showHarness', () => {
    const buttons = source.match(/show(Information|Warning)Message\([^;]*?'Show the board'\)[^;]*;/gs);
    expect(buttons).toHaveLength(3);
    for (const button of buttons ?? []) expect(button).toContain('showHarness()');
    expect(source).not.toContain("'Open the panel'");
  });
});
