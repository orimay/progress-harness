import { readdirSync, readFileSync, statSync } from 'node:fs';
import { homedir, userInfo } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * THE EXTENSION IS PORTABLE. USER RULING, 2026-09-28: no file in this repo names the machine it
 * was written on — not the home directory, not the user's name (not even part of it), not the
 * folder that holds the checkout. A worker brief that carried an absolute helper path pointed every
 * other machine at a file that does not exist there.
 *
 * The forbidden strings are read off THIS machine, so the guard never spells them out itself.
 */

const REPO = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const SKIP = new Set(['node_modules', 'dist', '.jj', '.git', '.guide', '.tmp-fmtfix']);
const TEXT = /\.(ts|mts|mjs|js|vue|json|md|sh|css|html)$|^[^.]+$/;

function files(dir: string): string[] {
  return readdirSync(dir).flatMap(name => {
    if (SKIP.has(name)) return [];
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return files(path);
    return TEXT.test(name) ? [path] : [];
  });
}

function forbidden(): string[] {
  const home = homedir();
  const user = userInfo().username;
  // The checkout's parent folders below home, e.g. `Projects/<monorepo>`.
  const above = relative(home, join(REPO, '..', '..'));
  const out = [home, user, user.slice(0, 6)];
  if (above && !above.startsWith('..')) out.push(above);
  return out.filter(s => s.length >= 4);
}

describe('no file names the machine it was written on', () => {
  it('holds no home path, user name or checkout folder', () => {
    const needles = forbidden();
    const hits = files(REPO).flatMap(path => {
      const text = readFileSync(path, 'utf8').toLowerCase();
      return needles
        .filter(n => text.includes(n.toLowerCase()))
        .map(n => `${relative(REPO, path)}: ${n}`);
    });
    expect(hits).toEqual([]);
  });
});

/**
 * THE EXTENSION DOES NOT KNOW THE TOOLS INSTALLED ON ITS AUTHOR'S MACHINE. USER RULING, 2026-09-28:
 * an agent may be pointed at what the PROJECT declares (CLAUDE.md, AGENTS.md, skills, MCP servers),
 * never at what merely happens to be installed here — another user has none of it. So no code path
 * calls these tools and no text an agent reads recommends them. Comments may still record history.
 */
const MACHINE_TOOLS: [RegExp, string][] = [
  [/\bjj (?:log|diff|show|status|file|op|evolog|commit|squash|root|describe)\b|ask\('jj'/, 'jj'],
  [/jj-commit|jj-show/, 'jj helpers'],
  [/playwright-cli/, 'playwright-cli'],
  // vp / vpx / vpr are a public toolchain and may be named; the monorepo's own wrapper may not.
  [/vp-test/, 'the vp-test wrapper'],
  [/test-strict\.sh/, 'test-strict.sh'],
];

/**
 * The author's other projects, and the monorepo layout around this package. Named nowhere — not
 * in a test, not in a comment (user ruling, 2026-09-28).
 */
const SIBLING_PROJECTS =
  /focus-assistant|memory-cli|\bpwa\b|vscode-ext\/|plugins\/progress-guide|packages\/guide-cli|web-app/i;

describe('no file names a sibling project of its author', () => {
  it('holds none of them anywhere', () => {
    const self = fileURLToPath(import.meta.url);
    const hits = files(REPO).filter(path => path !== self).flatMap(path =>
      readFileSync(path, 'utf8')
        .split('\n')
        .filter(line => SIBLING_PROJECTS.test(line))
        .map(line => `${relative(REPO, path)}: ${line.trim().slice(0, 100)}`),
    );
    expect(hits).toEqual([]);
  });
});

function codeLines(path: string): string[] {
  const lines = readFileSync(path, 'utf8').split('\n');
  if (path.endsWith('.md')) return lines;
  return lines.filter(l => !/^\s*(\/\/|\*|\/\*)/.test(l));
}

describe('no code path or agent-facing text leans on a tool of this machine', () => {
  it('names none of them outside comments', () => {
    const src = files(join(REPO, 'src')).filter(p => !/\.test\.ts$/.test(p));
    const hits = src.flatMap(path =>
      codeLines(path).flatMap(line =>
        MACHINE_TOOLS.filter(([re]) => re.test(line)).map(([, what]) => `${relative(REPO, path)}: ${what}: ${line.trim().slice(0, 100)}`),
      ),
    );
    expect(hits).toEqual([]);
  });
});
