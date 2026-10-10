/**
 * WHAT SKILLS AND PLUGINS THIS MACHINE OFFERS AGENTS — the list the Profiles tab switches on and off
 * (`plugins.ts` applies the choice). Read on start and on the tab's "Reload" button only: it walks
 * directories and runs `opencode debug skill`, too slow for every snapshot.
 *
 * Sources: per claude account, what its workers see (`claudeSkills`), opencode's own skill
 * list (it also reads the claude folders, so names merge), and the claude plugins installed for the
 * user or for this project, each with its skills and whether it carries hooks.
 */
import { randomUUID } from 'crypto';
import { execFile } from '../shared/low-priority.ts';
import { mkdtempSync, readFileSync } from 'fs';
import { access, readdir, readFile, rm, stat } from 'fs/promises';
import { homedir, tmpdir } from 'os';
import { dirname, join, resolve, sep } from 'path';
import type { PluginEntry, Profile, SkillEntry } from '../shared/protocol.ts';
import { claudeTranscriptPath } from './backends/claude.ts';
import { BACKENDS, findBin } from './backends/index.ts';
import type { SkillInfo } from './backends/types.ts';
import { claudeSpawnEnv, pluginAllowed } from './plugins.ts';

const exists = (path: string) => access(path).then(
  () => true,
  () => false,
);

/** `name:`, `description:` and `author:` (top level or under `metadata:`) from a SKILL.md's
 *  frontmatter; the folder name when it has none. Async: a machine with many skills held the
 *  host for 0.6 s reading them one by one. */
export async function readSkill(file: string, fallback: string): Promise<SkillInfo> {
  let text = '';
  try {
    text = await readFile(file, 'utf8');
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
export async function skillsIn(dir: string, depth = 3): Promise<SkillInfo[]> {
  if (depth === 0) return [];
  let entries: string[] = [];
  try {
    entries = await readdir(dir);
  } catch {
    return [];
  }
  const found = await Promise.all(
    entries.map(async (entry): Promise<SkillInfo[]> => {
      if (entry === 'node_modules' || entry.startsWith('.')) return [];
      const path = join(dir, entry);
      try {
        if (!(await stat(path)).isDirectory()) return [];
      } catch {
        return [];
      }
      const file = join(path, 'SKILL.md');
      return (await exists(file)) ? [await readSkill(file, entry)] : skillsIn(path, depth - 1);
    }),
  );
  return found.flat();
}

interface Installed {
  installPath?: string;
  projectPath?: string;
  scope?: string;
}

/** Claude plugins installed for the user, or for `root` (or a folder above it). */
export async function scanPlugins(
  root: string | undefined,
  claudeDir = join(homedir(), '.claude'),
): Promise<PluginEntry[]> {
  let installed: Record<string, Installed[]> = {};
  try {
    installed = (
      JSON.parse(await readFile(join(claudeDir, 'plugins', 'installed_plugins.json'), 'utf8')) as {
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
    if (!install || !(await exists(install))) continue;
    let manifest: { description?: string; hooks?: unknown; skills?: string | string[] } = {};
    try {
      manifest = JSON.parse(await readFile(join(install, '.claude-plugin', 'plugin.json'), 'utf8'));
    } catch {
      // No manifest: the plugin still loads from its default folders.
    }
    const skillDirs = [manifest.skills ?? []].flat().map(p => join(install, p));
    if (!skillDirs.length) skillDirs.push(join(install, 'skills'));
    out.push({
      id,
      description: manifest.description ?? '',
      skills: (await Promise.all(skillDirs.map(d => skillsIn(d, 2)))).flat().map(s => s.name),
      hooks: !!manifest.hooks || (await exists(join(install, 'hooks', 'hooks.json'))),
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
 * Every skill name a claude worker on the account in `configDir` is offered, from the CLI's own
 * `system/init` event and the `skill_listing` its transcript records (the init event leaves out
 * some the model is offered, `init` and `security-review` among them); none when neither can be
 * read. No CLI command lists its built-ins, and both only come once a prompt is sent: a model the
 * CLI does not know ends the run right after them, at no cost. Run in an empty folder, so no
 * project skills mix in.
 */
export function probeClaudeSkills(bin: string, configDir: string): Promise<string[]> {
  const cwd = mkdtempSync(join(tmpdir(), 'ph-skills-'));
  const sessionId = randomUUID();
  return new Promise(done => {
    execFile(
      bin,
      [
        '-p',
        '--strict-mcp-config',
        '--model',
        'no-such-model',
        '--session-id',
        sessionId,
        '--output-format',
        'stream-json',
        '--verbose',
        'hi',
      ],
      { cwd, env: { ...process.env, ...claudeSpawnEnv(configDir) }, timeout: 30_000, maxBuffer: 16 * 1024 * 1024 },
      (_err, out) => {
        const transcript = claudeTranscriptPath(configDir, cwd, sessionId);
        let listed = '';
        try {
          listed = readFileSync(transcript, 'utf8');
        } catch {}
        void rm(dirname(transcript), { recursive: true, force: true }).catch(() => {});
        void rm(cwd, { recursive: true, force: true }).catch(() => {});
        done(probedSkillNames(String(out), listed));
      },
    ).stdin?.end();
  });
}

/** The skill names in a probe's `system/init` event (first line of `out`) and in the `skill_listing`
 *  attachment of its `transcript`, init's first. */
export function probedSkillNames(out: string, transcript: string): string[] {
  const names: string[] = [];
  try {
    const init = (JSON.parse(out.split('\n')[0] ?? '') as { skills?: string[] }).skills;
    if (Array.isArray(init)) names.push(...init);
  } catch {}
  for (const line of transcript.split('\n')) {
    if (!line.includes('"skill_listing"')) continue;
    try {
      const listed = (JSON.parse(line) as { attachment?: { names?: string[] } }).attachment?.names;
      if (Array.isArray(listed)) names.push(...listed);
    } catch {}
  }
  return [...new Set(names)];
}

/**
 * The skills each claude account's workers see in `root`: the project's `.claude/skills`, the
 * account's own `<config dir>/skills` (`synced/` holds its claude.ai skills, which workers are
 * offered as `anthropic-skills:<name>`), and the CLI's built-ins. A profile with no config dir
 * runs on `~/.claude`; one with a config dir never sees `~/.claude/skills`. Plugin skills
 * (`plugin:skill`) are left to their plugin.
 */
export async function claudeSkills(
  bin: string,
  root: string | undefined,
  profiles: Profile[],
  probe = probeClaudeSkills,
): Promise<SkillInfo[]> {
  const accounts = new Map<string, string[]>();
  for (const p of profiles) {
    if (p.backend !== 'claude') continue;
    const dir = p.configDir ?? '';
    accounts.set(dir, [...(accounts.get(dir) ?? []), p.name]);
  }
  if (!accounts.size) return [];
  const all = [...accounts.values()].flat();
  const project: SkillInfo[] = (root ? await skillsIn(join(root, '.claude', 'skills')) : []).map(s => ({
    ...s,
    origin: 'project',
    accounts: all,
  }));
  const out = [...project];
  const synced = `${sep}synced${sep}`;
  for (const [dir, names] of accounts) {
    const own: SkillInfo[] = (await skillsIn(join(dir || join(homedir(), '.claude'), 'skills'))).map(s =>
      s.location?.includes(synced)
        ? { ...s, name: `anthropic-skills:${s.name}`, origin: 'claude.ai', accounts: names }
        : { ...s, origin: 'account', accounts: names },
    );
    const known = new Set([...project, ...own].map(s => s.name));
    for (const name of await probe(bin, dir)) {
      if (known.has(name)) continue;
      const fromClaudeAi = name.startsWith('anthropic-skills:');
      if (name.includes(':') && !fromClaudeAi) continue;
      own.push({ name, description: '', origin: fromClaudeAi ? 'claude.ai' : 'built-in', accounts: names });
    }
    out.push(...own);
  }
  return out;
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
        origins: [],
        accounts: [],
      };
      if (!entry.description) entry.description = s.description;
      if (!entry.author && s.author) entry.author = s.author;
      if (!entry.location && s.location) entry.location = s.location;
      if (here && s.location && resolve(s.location).startsWith(here)) entry.scope = 'workspace';
      if (!entry.from.includes(from)) entry.from.push(from);
      if (s.origin && !entry.origins.includes(s.origin)) entry.origins.push(s.origin);
      for (const a of s.accounts ?? []) if (!entry.accounts.includes(a)) entry.accounts.push(a);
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
    plugins.push(...((await b.plugins?.(opts.root)) ?? []));
    sources.push([b.id, await (b.listSkills?.(bin, opts.root, opts.profiles) ?? Promise.resolve([]))]);
  }
  return { plugins, skills: mergeSkills(sources, opts.root, lockAuthors()) };
}
