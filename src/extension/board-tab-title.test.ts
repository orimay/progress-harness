import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

/**
 * THE BOARD TAB READS "Progress" AND WEARS THE EXTENSION ICON.
 *
 * USER REPORT, 2026-10-01: "Ext still says "Progress: Board" instead of "Progress". And icon still
 * doesn't reflect the ext."
 *
 * Asserted against the source because the panel title and icon are VS Code API arguments this
 * suite does not run.
 */
const source = readFileSync(new URL('./index.ts', import.meta.url), 'utf8');

const start = source.indexOf('function openPanel(');
const openPanel = source.slice(start, source.indexOf('\n}\n', start));

describe('the board editor tab', () => {
  it('is titled Progress', () => {
    const call = openPanel.slice(openPanel.indexOf('createWebviewPanel('));
    expect(call).toMatch(/^createWebviewPanel\(\s*'progressHarness\.board',\s*'Progress',/);
    expect(source).not.toContain("'Progress: Board'");
  });

  it('shows the extension icon the activity bar uses', () => {
    expect(openPanel).toContain(
      "panel.iconPath = vscode.Uri.joinPath(context.extensionUri, 'media', 'harness-activity.svg')",
    );
  });
});
