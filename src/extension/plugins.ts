/**
 * `--settings` that turns OFF every plugin the workspace or the user has enabled.
 *
 * Read from the same two files the CLI reads (`<cwd>/.claude/settings.json` and `~/.claude/…`),
 * because a plugin has to be named to be disabled. Nothing found means nothing to disable, and the
 * flag is omitted rather than passed empty.
 *
 * Both a judge and a worker need this, for the same reason: they run inside the tracker's own root,
 * so they inherit whatever that project enables — and the project file WINS over `~/.claude`, so a
 * plugin switched off for the user is still on for anything the harness spawns there.
 */
import { existsSync, readFileSync } from 'fs';
import { homedir } from 'os';
import { join } from 'path';

export function disablePluginsArgs(cwd?: string): string[] {
  const names = new Set<string>();
  for (const file of [
    cwd ? join(cwd, '.claude', 'settings.json') : undefined,
    cwd ? join(cwd, '.claude', 'settings.local.json') : undefined,
    join(homedir(), '.claude', 'settings.json'),
  ]) {
    if (!file || !existsSync(file)) continue;
    try {
      const parsed = JSON.parse(readFileSync(file, 'utf8')) as {
        enabledPlugins?: Record<string, unknown>;
      };
      for (const name of Object.keys(parsed.enabledPlugins ?? {})) names.add(name);
    } catch {
      // A settings file we cannot read is one we cannot name plugins from — the run still happens.
    }
  }
  if (names.size === 0) return [];
  const off = Object.fromEntries([...names].map(name => [name, false]));
  return ['--settings', JSON.stringify({ enabledPlugins: off })];
}
