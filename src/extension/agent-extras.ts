/**
 * WHAT SKILLS AND PLUGINS THIS MACHINE OFFERS AGENTS — the list the Profiles tab switches on and off
 * (`plugins.ts` applies the choice). Read on start and on the tab's "Reload" button only: it walks
 * directories and runs `opencode debug skill`, too slow for every snapshot.
 *
 * Sources: claude skill folders (user, project, each account's config dir), opencode's own skill
 * list (it also reads the claude folders, so names merge), and the claude plugins installed for the
 * user or for this project, each with its skills and whether it carries hooks.
 */
import { execFile } from '../shared/low-priority.ts';
import { existsSync, readdirSync, readFileSync, statSync } from 'fs';
import { homedir } from 'os';
import { join, resolve } from 'path';
import type { PluginEntry, Profile, SkillEntry } from '../shared/protocol.ts';
import { BACKENDS, findBin } from './backends/index.ts';
import type { SkillInfo } from './backends/types.ts';
import { pluginAllowed } from './plugins.ts';

/** `name:`, `description:` and `author:` (top level or under `metadata:`) from a SKILL.md's
 *  frontmatter; the folder name when it has none. */
export function readSkill(file: string, fallback: string): SkillInfo {
  let text = '';
  try {
    text = readFileSync(file, 'utf8');
  } catch {
    return { name: fallback, description: '', location: file };
  }
  const front = /^---\n([\s\S]*?)\n---/.exec(text)?.[1] ?? '';
  const field = (key: string, indent = '') =>
    new RegExp(`^${indent}${key}:\\s*(.+)$`, 'm').exec(front)?.[1]?.trim().replace(/^["']|["']$/g, '') ?? '';
  const author = field('author', '\\s*');
  return {
    name: field('name') || fallback,
    description: field('description'),
    location: file,
    ...(author ? { author } : {}),
  };
}

/** Every `<dir>/**\/SKILL.md` a few levels down (synced skills sit one folder deeper). */
export function skillsIn(dir: string, depth = 3): SkillInfo[] {
  if (depth === 0 || !existsSync(dir)) return [];
  const out: SkillInfo[] = [];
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
export function opencodeSkills(bin: null | string): Promise<SkillInfo[]> {
  if (!bin) return Promise.resolve([]);
  return new Promise(done => {
    execFile(bin, ['debug', 'skill'], { timeout: 30_000, maxBuffer: 64 * 1024 * 1024 }, (err, out) => {
      if (err) return done([]);
      try {
        const list = JSON.parse(out) as { description?: string; location?: string; name?: string }[];
        done(
          list
            .filter(s => s.name)
            .map(s => ({
              name: s.name!,
              description: s.description ?? '',
              ...(s.location?.startsWith('/') ? { location: s.location } : {}),
            })),
        );
      } catch {
        done([]);
      }
    });
  });
}

/**
 * The owner each skill installed by the `skills` CLI came from (`~/.agents/.skill-lock.json`,
 * `source: "<owner>/<repo>"`), by skill name. Most skills name no author in their frontmatter;
 * this is where the rest of them say who wrote them.
 */
export function lockAuthors(home = homedir()): Record<string, string> {
  try {
    const lock = JSON.parse(readFileSync(join(home, '.agents', '.skill-lock.json'), 'utf8')) as {
      skills?: Record<string, { source?: string }>;
    };
    return Object.fromEntries(
      Object.entries(lock.skills ?? {}).flatMap(([name, s]) => {
        const owner = s.source?.split('/')[0];
        return owner ? [[name, owner]] : [];
      }),
    );
  } catch {
    return {};
  }
}

/**
 * Skills by name, each with where it comes from; a name found twice is one entry. A skill is
 * `workspace` when any copy sits inside `root`; its author is the first one a copy names, else the
 * one `authors` holds for its name.
 */
export function mergeSkills(
  sources: [string, SkillInfo[]][],
  root?: string,
  authors: Record<string, string> = {},
): SkillEntry[] {
  const here = root ? resolve(root) + '/' : undefined;
  const byName = new Map<string, SkillEntry>();
  for (const [from, skills] of sources) {
    for (const s of skills) {
      const entry = byName.get(s.name) ?? {
        name: s.name,
        description: s.description,
        from: [],
        author: '',
        scope: 'global',
      };
      if (!entry.description) entry.description = s.description;
      if (!entry.author && s.author) entry.author = s.author;
      if (here && s.location && resolve(s.location).startsWith(here)) entry.scope = 'workspace';
      if (!entry.from.includes(from)) entry.from.push(from);
      byName.set(s.name, entry);
    }
  }
  for (const entry of byName.values()) if (!entry.author) entry.author = authors[entry.name] ?? '';
  return [...byName.values()].sort((a, b) => a.name.localeCompare(b.name));
}

/** Everything the Profiles tab lists: skills not owned by a plugin, and the plugins, from every
 *  backend that has a CLI here. */
export async function scanExtras(opts: {
  root: string | undefined;
  profiles: Profile[];
}): Promise<{ plugins: PluginEntry[]; skills: SkillEntry[] }> {
  const plugins: PluginEntry[] = [];
  const sources: [string, SkillInfo[]][] = [];
  for (const b of BACKENDS) {
    const bin = findBin(b);
    if (!bin) continue;
    plugins.push(...(b.plugins?.(opts.root) ?? []));
    const listed = await (b.listSkills?.(bin) ?? Promise.resolve([]));
    sources.push([b.id, [...(b.skillDirs?.(opts.root, opts.profiles) ?? []).flatMap(d => skillsIn(d)), ...listed]]);
  }
  return { plugins, skills: mergeSkills(sources, opts.root, lockAuthors()) };
}
