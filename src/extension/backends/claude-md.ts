/**
 * THE CLAUDE.md FILES THE CLI WOULD LOAD, as one text for `--append-system-prompt`.
 *
 * The CLI puts them in the first USER message, which is written to the prompt cache fresh on every
 * run; sent as part of the system prompt they are read from the cache like the brief. MEASURED
 * 2026-10-02: about 2.5k of first-turn cache write. So a run sets CLAUDE_CODE_DISABLE_CLAUDE_MDS=1
 * and gets this text instead — which only holds if it is the same files the CLI would have found.
 *
 * Discovery as OBSERVED on claude 2.1.286 by capturing its first request on a fixture tree:
 * - managed policy `CLAUDE.md`, then the config dir's (`CLAUDE_CONFIG_DIR`, else `~/.claude`)
 *   `CLAUDE.md` and `rules/**.md`;
 * - then every directory from `/` down to the real cwd: `CLAUDE.md`, `.claude/CLAUDE.md`,
 *   `.claude/rules/**.md`, `CLAUDE.local.md`;
 * - rules in plain readdir order, recursively; a rule whose frontmatter names `paths` is loaded
 *   only when a matching file is read, so it is left out here;
 * - each file is followed by its `@path` imports, depth first, up to four levels below it.
 *   Imports in code spans and fences do not count; a project file's import that lands outside the
 *   cwd needs the user's approval and is dropped; a file already loaded is not loaded again;
 * - frontmatter and line-leading HTML comments are dropped, the rest trimmed, blank files skipped.
 */
import { opendirSync, readFileSync, realpathSync, statSync } from 'fs';
import { homedir } from 'os';
import { dirname, isAbsolute, join, resolve, sep } from 'path';

type Kind = 'Local' | 'Managed' | 'Project' | 'User';

const LABEL: Record<Kind, string> = {
  Managed: 'organization-managed policy instructions',
  User: "user's private global instructions for all projects",
  Project: 'project instructions, checked into the codebase',
  Local: "user's private project instructions, not checked in",
};

const HEADER =
  'Codebase and user instructions are shown below. Be sure to adhere to these instructions. ' +
  'IMPORTANT: These instructions OVERRIDE any default behavior and you MUST follow them exactly as written.';

const MAX_IMPORT_DEPTH = 4;

/**
 * `progressHarness.claudeMdExcludes` as one matcher, read like the CLI's own `claudeMdExcludes`:
 * globs (or absolute paths) against the absolute file path, `**` across directories, `*` and `?`
 * within one, dotfiles included, `~/` from home. A file the user keeps for their own sessions only
 * stays out of every agent's prompt; it is re-read on every turn otherwise (MEASURED 2026-10-25:
 * one 8.1k-char rule file was 17-20% of the worker system prompt, 4.1% of harness spend).
 */
function excluder(patterns: string[], home: string): (path: string) => boolean {
  const res = patterns
    .filter(Boolean)
    .map(p => (p.startsWith('~/') ? join(home, p.slice(2)) : p).replaceAll('\\', '/'))
    .map(p => {
      const body = p
        .split(/(\*\*\/|\*\*|\*|\?)/)
        .map(part =>
          part === '**/'
            ? '(?:.*/)?'
            : part === '**'
              ? '.*'
              : part === '*'
                ? '[^/]*'
                : part === '?'
                  ? '[^/]'
                  : part.replace(/[.+^${}()|[\]\\]/g, '\\$&'),
        )
        .join('');
      return new RegExp(`^${body}$`);
    });
  return path => res.some(re => re.test(path.replaceAll('\\', '/')));
}

export const MANAGED_CLAUDE_MD_DIR =
  process.platform === 'darwin' ? '/Library/Application Support/ClaudeCode' : '/etc/claude-code';

function real(path: string): string | undefined {
  try {
    return realpathSync(path);
  } catch {
    return undefined;
  }
}

function isFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

/** Frontmatter split off; `conditional` when it names `paths` (an empty list does not count). */
function parse(raw: string): { body: string; conditional: boolean } {
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(raw);
  if (!m) return { body: raw, conditional: false };
  const body = raw.slice(m[0].length);
  const paths = /^paths:[ \t]*(.*)$/m.exec(m[1]);
  if (!paths) return { body, conditional: false };
  const inline = paths[1].trim();
  const conditional = inline
    ? !/^\[\s*\]$/.test(inline)
    : /^paths:[^\n]*\n[ \t]*-[ \t]*\S/m.test(m[1]);
  return { body, conditional };
}

/** Line-leading HTML comments dropped, outside fences. */
function stripComments(body: string): string {
  const out: string[] = [];
  let fence = false;
  let comment = false;
  for (const line of body.split('\n')) {
    if (comment) {
      if (line.includes('-->')) comment = false;
      continue;
    }
    if (/^\s*(```|~~~)/.test(line)) fence = !fence;
    if (!fence && /^\s*<!--/.test(line)) {
      if (!line.includes('-->')) comment = true;
      continue;
    }
    out.push(line);
  }
  return out.join('\n');
}

/** `@path` references outside code spans and fences. */
function importsOf(body: string): string[] {
  const prose = body.replace(/^\s*(```|~~~)[\s\S]*?^\s*\1.*$/gm, '').replace(/`[^`\n]*`/g, '');
  return [...prose.matchAll(/(?:^|\s)@((?:[^\s\\]|\\ )+)/g)].map(m => m[1].replace(/\\ /g, ' '));
}

/** Every `.md` under a rules dir, in raw readdir order (`readdirSync` sorts), recursively. */
function ruleFiles(dir: string): string[] {
  const names: string[] = [];
  try {
    const handle = opendirSync(dir);
    for (let entry = handle.readSync(); entry; entry = handle.readSync()) names.push(entry.name);
    handle.closeSync();
  } catch {
    return [];
  }
  return names.flatMap(name => {
    const path = join(dir, name);
    try {
      if (statSync(path).isDirectory()) return ruleFiles(path);
    } catch {
      return [];
    }
    return name.endsWith('.md') ? [path] : [];
  });
}

export function claudeMdText(
  cwd: string,
  configDir: string,
  home = homedir(),
  managedDir = MANAGED_CLAUDE_MD_DIR,
  excludes: string[] = [],
): string {
  const root = real(cwd) ?? resolve(cwd);
  const excluded = excluder(excludes, home);
  const seen = new Set<string>();
  const blocks: string[] = [];

  const load = (path: string, kind: Kind, rule: boolean, depth: number): void => {
    const key = real(path);
    if (!key || seen.has(key) || !isFile(key)) return;
    // The CLI never lets managed policy be excluded.
    if (kind !== 'Managed' && (excluded(path) || excluded(key))) return;
    let raw: string;
    try {
      raw = readFileSync(key, 'utf8');
    } catch {
      return;
    }
    const { body, conditional } = parse(raw);
    if (rule && conditional) return;
    seen.add(key);
    const text = stripComments(body).trim();
    if (text) blocks.push(`Contents of ${path} (${LABEL[kind]}):\n\n${text}`);
    if (depth >= MAX_IMPORT_DEPTH) return;
    for (const ref of importsOf(body)) {
      const absolute = ref.startsWith('~/') || isAbsolute(ref);
      const target = ref.startsWith('~/')
        ? join(home, ref.slice(2))
        : isAbsolute(ref)
          ? ref
          : resolve(dirname(key), ref);
      if (kind === 'Project' || kind === 'Local') {
        const at = real(target) ?? target;
        if (at !== root && !at.startsWith(root + sep)) continue;
      }
      load(absolute ? target : (real(target) ?? target), kind, false, depth + 1);
    }
  };

  load(join(managedDir, 'CLAUDE.md'), 'Managed', false, 0);
  // An EMPTY configDir means the default.
  const userDir = configDir || join(home, '.claude');
  load(join(userDir, 'CLAUDE.md'), 'User', false, 0);
  for (const rule of ruleFiles(real(join(userDir, 'rules')) ?? '')) load(rule, 'User', true, 0);

  const dirs: string[] = [];
  for (let dir = root; ; dir = dirname(dir)) {
    dirs.unshift(dir);
    if (dirname(dir) === dir) break;
  }
  for (const dir of dirs) {
    load(join(dir, 'CLAUDE.md'), 'Project', false, 0);
    load(join(dir, '.claude', 'CLAUDE.md'), 'Project', false, 0);
    for (const rule of ruleFiles(join(dir, '.claude', 'rules'))) load(rule, 'Project', true, 0);
    load(join(dir, 'CLAUDE.local.md'), 'Local', false, 0);
  }
  return blocks.length ? `${HEADER}\n\n${blocks.join('\n\n')}` : '';
}
