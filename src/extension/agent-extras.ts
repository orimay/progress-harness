/**
 * WHAT SKILLS AND PLUGINS THIS MACHINE OFFERS AGENTS — the list the Profiles tab switches on and off
 * (`plugins.ts` applies the choice). Read on start and on the tab's "Reload" button only: it walks
 * directories and runs `opencode debug skill`, too slow for every snapshot.
 *
 * Sources: claude skill folders (user, project, each account's config dir), opencode's own skill
 * list (it also reads the claude folders, so names merge), and the claude plugins installed for the
 * user or for this project, each with its skills and whether it carries hooks.
 */
import { execFile } from 'child_process';
import { existsSync, readdirSync, readFileSync, statSync } from 'fs';
import { homedir } from 'os';
import { join, resolve } from 'path';
import type { PluginEntry, SkillEntry } from '../shared/protocol.ts';
import { pluginAllowed } from './plugins.ts';

/** `name:` and `description:` from a SKILL.md's frontmatter; the folder name when it has none. */
export function readSkill(file: string, fallback: string): { description: string; name: string } {
  let text = '';
  try {
    text = readFileSync(file, 'utf8');
  } catch {
    return { name: fallback, description: '' };
  }
  const front = /^---\n([\s\S]*?)\n---/.exec(text)?.[1] ?? '';
  const field = (key: string) =>
    new RegExp(`^${key}:\\s*(.+)$`, 'm').exec(front)?.[1]?.trim().replace(/^["']|["']$/g, '') ?? '';
  return { name: field('name') || fallback, description: field('description') };
}

/** Every `<dir>/**\/SKILL.md` a few levels down (synced skills sit one folder deeper). */
export function skillsIn(dir: string, depth = 3): { description: string; name: string }[] {
  if (depth === 0 || !existsSync(dir)) return [];
  const out: { description: string; name: string }[] = [];
  let entries: string[] = [];
  try {
    entries = readdirSync(dir);
  } catch {
    return out;
  }
  for (const entry of entries) {
    if (entry === 'node_modules' || entry.startsWith('.')) continue;
    const path = join(dir, entry);
    try {
      if (!statSync(path).isDirectory()) continue;
    } catch {
      continue;
    }
    const file = join(path, 'SKILL.md');
    if (existsSync(file)) out.push(readSkill(file, entry));
    else out.push(...skillsIn(path, depth - 1));
  }
  return out;
}

interface Installed {
  installPath?: string;
  projectPath?: string;
  scope?: string;
}

/** Claude plugins installed for the user, or for `root` (or a folder above it). */
export function scanPlugins(root: string | undefined, claudeDir = join(homedir(), '.claude')): PluginEntry[] {
  let installed: Record<string, Installed[]> = {};
  try {
    installed = (
      JSON.parse(readFileSync(join(claudeDir, 'plugins', 'installed_plugins.json'), 'utf8')) as {
        plugins?: Record<string, Installed[]>;
      }
    ).plugins ?? {};
  } catch {
    return [];
  }
  const here = root ? resolve(root) : undefined;
  const out: PluginEntry[] = [];
  for (const [id, installs] of Object.entries(installed)) {
    if (!pluginAllowed(id)) continue;
    const fits = installs.filter(
      i =>
        i.installPath &&
        (i.scope === 'user' ||
          (here && i.projectPath && (here + '/').startsWith(resolve(i.projectPath) + '/'))),
    );
    const install = fits.at(-1)?.installPath;
    if (!install || !existsSync(install)) continue;
    let manifest: { description?: string; hooks?: unknown; skills?: string | string[] } = {};
    try {
      manifest = JSON.parse(readFileSync(join(install, '.claude-plugin', 'plugin.json'), 'utf8'));
    } catch {
      // No manifest: the plugin still loads from its default folders.
    }
    const skillDirs = [manifest.skills ?? []].flat().map(p => join(install, p));
    if (!skillDirs.length) skillDirs.push(join(install, 'skills'));
    out.push({
      id,
      description: manifest.description ?? '',
      skills: skillDirs.flatMap(d => skillsIn(d, 2)).map(s => s.name),
      hooks: !!manifest.hooks || existsSync(join(install, 'hooks', 'hooks.json')),
    });
  }
  return out.sort((a, b) => a.id.localeCompare(b.id));
}

/** opencode's own skill list, or none when it cannot be run. */
export function opencodeSkills(bin: string | null): Promise<{ description: string; name: string }[]> {
  if (!bin) return Promise.resolve([]);
  return new Promise(done => {
    execFile(bin, ['debug', 'skill'], { timeout: 30_000, maxBuffer: 64 * 1024 * 1024 }, (err, out) => {
      if (err) return done([]);
      try {
        const list = JSON.parse(out) as { description?: string; name?: string }[];
        done(list.filter(s => s.name).map(s => ({ name: s.name!, description: s.description ?? '' })));
      } catch {
        done([]);
      }
    });
  });
}

/** Skills by name, each with where it comes from; a name found twice is one entry. */
export function mergeSkills(sources: [string, { description: string; name: string }[]][]): SkillEntry[] {
  const byName = new Map<string, SkillEntry>();
  for (const [from, skills] of sources) {
    for (const s of skills) {
      const entry = byName.get(s.name) ?? { name: s.name, description: s.description, from: [] };
      if (!entry.description) entry.description = s.description;
      if (!entry.from.includes(from)) entry.from.push(from);
      byName.set(s.name, entry);
    }
  }
  return [...byName.values()].sort((a, b) => a.name.localeCompare(b.name));
}

/** Everything the Profiles tab lists: skills not owned by a plugin, and the plugins. */
export async function scanExtras(opts: {
  claudeDirs: string[];
  opencodeBin: string | null;
  root: string | undefined;
}): Promise<{ plugins: PluginEntry[]; skills: SkillEntry[] }> {
  const plugins = scanPlugins(opts.root);
  const claude = [
    ...opts.claudeDirs.flatMap(d => skillsIn(join(d, 'skills'))),
    ...(opts.root ? skillsIn(join(opts.root, '.claude', 'skills')) : []),
  ];
  const skills = mergeSkills([
    ['claude', claude],
    ['opencode', await opencodeSkills(opts.opencodeBin)],
  ]);
  return { plugins, skills };
}
