import { existsSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
// @ts-expect-error -- a dev-only .mjs script with no type declarations
import * as launch from '../../scripts/editor-launch.mjs';

/**
 * A development host launched by a probe never runs against the user's own editor: it gets a
 * throwaway profile and an empty extensions dir, so the user's extensions, accounts and settings
 * stay out of it and nothing asks them to sign in. USER REPORT, 2026-10-02: "when you launch
 * editors, it interferes with my work, asks to sign in".
 */
const { CODE_APP, editorLaunchArgs, makeIsolatedProfile } = launch as {
  CODE_APP: string;
  editorLaunchArgs: (o: Record<string, unknown>) => string[];
  makeIsolatedProfile: () => { userDataDir: string; extensionsDir: string };
};

const scripts = join(__dirname, '..', '..', 'scripts');

describe('editor launch', () => {
  it('runs on a fresh profile and extensions dir under the temp dir, never the user one', () => {
    const { userDataDir, extensionsDir } = makeIsolatedProfile();
    try {
      for (const dir of [userDataDir, extensionsDir]) {
        expect(dir.startsWith(tmpdir())).toBe(true);
        expect(dir).not.toContain('Library/Application Support/Code');
        expect(dir).not.toContain('.vscode/extensions');
      }
      expect(readdirSync(extensionsDir)).toEqual([]);
      // Trap 4: the unix socket under the profile dir dies past 103 characters
      expect(userDataDir.length).toBeLessThan(80);

      const settings = JSON.parse(
        readFileSync(join(userDataDir, 'User', 'settings.json'), 'utf8'),
      ) as Record<string, unknown>;
      expect(settings['chat.disableAIFeatures']).toBe(true);
      expect(settings['workbench.startupEditor']).toBe('none');

      const args = editorLaunchArgs({
        userDataDir,
        extensionsDir,
        debugPort: 9345,
        devPath: '/repo',
        workspace: '/tmp/ws',
      });
      expect(args).toContain(`--user-data-dir=${userDataDir}`);
      expect(args).toContain(`--extensions-dir=${extensionsDir}`);
      expect(args).toContain('--use-inmemory-secretstorage');
      expect(args).toContain('--skip-welcome');
    } finally {
      rmSync(userDataDir, { recursive: true, force: true });
      rmSync(extensionsDir, { recursive: true, force: true });
    }
  });

  it('is the only way a script here starts the editor binary', () => {
    const launchers = readdirSync(scripts).filter(name => {
      const path = join(scripts, name);
      return existsSync(path) && name.includes('.') && readFileSync(path, 'utf8').includes('Visual Studio Code.app');
    });
    expect(launchers).toEqual(['editor-launch.mjs']);
    expect(CODE_APP).toMatch(/Visual Studio Code\.app$/);

    const watchBoard = readFileSync(join(scripts, 'watch-board.mjs'), 'utf8');
    expect(watchBoard).toContain('makeIsolatedProfile()');
    expect(watchBoard).toMatch(/spawn\('open', \['-g', '-j', '-n', '-a', CODE_APP, '--args', \.\.\.args\]/);
    expect(watchBoard).not.toContain('bringToFront');
    expect(watchBoard).toMatch(/const args = editorLaunchArgs\(/);
  });
});
