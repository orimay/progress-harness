import { expect, test } from '@mshanemc/vscode-test-playwright';

test('Progress board webview renders in real VS Code', async ({ workbox, evaluateInVSCode }) => {
  await evaluateInVSCode((vscode) => vscode.commands.executeCommand('progress-harness.openPanel'));
  // VS Code nests webview content: outer iframe.webview, inner #active-frame.
  const board = workbox.frameLocator('iframe.webview').frameLocator('#active-frame');
  await expect(board.getByRole('navigation', { name: 'Sections of the Progress panel' })).toBeVisible({
    timeout: 120_000,
  });
});
