// oxlint-disable typescript/no-unsafe-assignment, typescript/no-unsafe-call, typescript/no-unsafe-return -- see below
// A dev-only .mjs script: the type-aware rules see its `node:` imports as untyped `any`, and there
// are no types at this boundary to check against.
/**
 * How every script here launches a VS Code development host without touching the user's own
 * editor: its own profile and its own (empty) extensions dir, so the user's installed extensions
 * (Copilot, GitHub auth, settings sync) never load, never prompt to sign in, and never read the
 * user's keychain or settings.
 */
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';

// Trap 9: The binary is named `Code`, not `Electron`
// Trap 3: Launch the binary directly, not via the `code` CLI
export const CODE_BIN = '/Applications/Visual Studio Code.app/Contents/MacOS/Code';

/** User settings of the throwaway profile: nothing in it asks for an account, an update or a
 *  first-run walkthrough. */
export const ISOLATED_USER_SETTINGS = {
  'chat.disableAIFeatures': true,
  'extensions.autoCheckUpdates': false,
  'extensions.autoUpdate': false,
  'security.workspace.trust.enabled': false,
  'telemetry.telemetryLevel': 'off',
  'update.mode': 'none',
  'workbench.enableExperiments': false,
  'workbench.startupEditor': 'none',
  'workbench.welcomePage.walkthroughs.openOnInstall': false,
};

/** Makes a fresh profile dir and extensions dir under the system temp dir, with the profile's
 *  user settings seeded. Trap 4: the profile path must stay SHORT (<103 chars). */
export function makeIsolatedProfile() {
  const userDataDir = mkdtempSync(resolve(tmpdir(), 'ph-ud-'));
  const extensionsDir = mkdtempSync(resolve(tmpdir(), 'ph-ext-'));
  mkdirSync(resolve(userDataDir, 'User'), { recursive: true });
  writeFileSync(
    resolve(userDataDir, 'User', 'settings.json'),
    JSON.stringify(ISOLATED_USER_SETTINGS, null, 2),
  );
  return { userDataDir, extensionsDir };
}

/** Command-line arguments of a development host that runs on the given throwaway profile. */
export function editorLaunchArgs({ userDataDir, extensionsDir, debugPort, devPath, workspace }) {
  return [
    `--user-data-dir=${userDataDir}`,
    `--extensions-dir=${extensionsDir}`,
    // Secrets stay in memory, so the dev host never asks the macOS keychain for the user's.
    '--use-inmemory-secretstorage',
    '--disable-workspace-trust',
    '--skip-welcome',
    '--skip-release-notes',
    '--new-window',
    `--remote-debugging-port=${debugPort}`,
    `--extensionDevelopmentPath=${devPath}`,
    workspace,
  ];
}
