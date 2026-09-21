import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { type WorkerBrief, workerCommand } from './agent-runtime.ts';

/**
 * A WORKER RUNS WITH NO PLUGINS.
 *
 * MEASURED 2026-09-18: worker transcripts showed the progress-guide Stop hook refusing to let the
 * turn end ("SESSION NOT COMPLETE — open work (43 open …)") — the same wedge that timed judges out
 * at 420s, reaching workers because the PROJECT settings file re-enables what `~/.claude` disables
 * and the worker's cwd is that project. These assert on the real argv assembly, from a settings
 * file on disk, because the whole failure was a config layer nobody had read.
 */

const rootWith = (enabled: Record<string, boolean>): string => {
  const root = mkdtempSync(join(tmpdir(), 'ph-worker-plugins-'));
  mkdirSync(join(root, '.claude'));
  writeFileSync(
    join(root, '.claude', 'settings.json'),
    JSON.stringify({ enabledPlugins: enabled }),
  );
  return root;
};

const briefOf = (projectRoot: string): WorkerBrief => ({
  role: 'task',
  model: 'claude-sonnet-5',
  profile: { name: 'default', backend: 'claude', models: [] },
  brief: 'test brief',
  guideCliBin: '/fake/guide',
  nodeBin: '/fake/node',
  projectRoot,
  idleMs: 30_000,
});

const settingsOf = (args: string[]): { enabledPlugins?: Record<string, boolean> } =>
  JSON.parse(args[args.indexOf('--settings') + 1]) as { enabledPlugins?: Record<string, boolean> };

describe('a worker spawns with every plugin turned off', () => {
  it('names the project-enabled plugin and sets it false', () => {
    const { args } = workerCommand(briefOf(rootWith({ 'progress-guide@focus-tools': true })));
    expect(settingsOf(args).enabledPlugins?.['progress-guide@focus-tools']).toBe(false);
  });

  it('reads the PROJECT settings file, not just the user one', () => {
    // The user file cannot name this plugin, so seeing it proves the worker's own root was read.
    const { args } = workerCommand(briefOf(rootWith({ 'only-in-this-project@x': true })));
    expect(settingsOf(args).enabledPlugins?.['only-in-this-project@x']).toBe(false);
  });

  it('puts --settings after the flags that must keep their order', () => {
    const { args } = workerCommand(briefOf(rootWith({ 'progress-guide@focus-tools': true })));
    expect(args.indexOf('--settings')).toBeGreaterThan(
      args.indexOf('--exclude-dynamic-system-prompt-sections'),
    );
  });
});
