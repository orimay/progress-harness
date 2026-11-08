import { readdirSync, readFileSync } from 'node:fs';
import { homedir, userInfo } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { LOCAL_ONLY_TOOLS, SEED } from '../tracker/recipes/seed.ts';

const [LOCAL_VCS] = LOCAL_ONLY_TOOLS;

/**
 * THE EXTENSION IS PORTABLE. USER RULING, 2026-09-28: no file in this repo names the machine it
 * was written on — not the home directory, not the user's name (not even part of it), not the
 * folder that holds the checkout. A worker brief that carried an absolute helper path pointed every
 * other machine at a file that does not exist there.
 *
 * The forbidden strings are read off THIS machine, so the guard never spells them out itself.
 */

const REPO = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const SKIP = new Set(['node_modules', 'dist', `.${LOCAL_VCS}`, ...SEED.repoMarkers, '.guide', '.tmp-fmtfix', '.vsix']);
const TEXT = /\.(ts|mts|mjs|js|vue|json|md|sh|css|html)$|^[^.]+$/;

function files(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    if (SKIP.has(entry.name)) return [];
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return files(path);
    return TEXT.test(entry.name) ? [path] : [];
  });
}

// One walk and one read for all three guards: under full-suite load each pass over the repo costs
// tens of seconds, so the guards share it.
let texts: Map<string, string> | undefined;
function repoTexts(): Map<string, string> {
  texts ??= new Map(files(REPO).map(path => [path, readFileSync(path, 'utf8')]));
  return texts;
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
    const hits = [...repoTexts()].flatMap(([path, raw]) => {
      const text = raw.toLowerCase();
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
  [new RegExp(String.raw`\b${LOCAL_VCS} (?:log|diff|show|status|file|op|evolog|commit|squash|root|describe)\b|ask\('${LOCAL_VCS}'`), LOCAL_VCS],
  [new RegExp(`${LOCAL_VCS}-show`), `the ${LOCAL_VCS}-show helper`],
  [/browsebot-cli/, 'browsebot-cli'],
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
    // Whole-file test first: only a file that matches is split into lines to report them.
    const hits = [...repoTexts()].filter(([path, text]) => path !== self && SIBLING_PROJECTS.test(text)).flatMap(([path, text]) =>
      text
        .split('\n')
        .filter(line => SIBLING_PROJECTS.test(line))
        .map(line => `${relative(REPO, path)}: ${line.trim().slice(0, 100)}`),
    );
    expect(hits).toEqual([]);
  });
});

function codeLines(path: string): string[] {
  const lines = repoTexts().get(path)!.split('\n');
  if (path.endsWith('.md')) return lines;
  return lines.filter(l => !/^\s*(\/\/|\*|\/\*)/.test(l));
}

describe('no code path or agent-facing text leans on a tool of this machine', () => {
  it('names none of them outside comments', () => {
    const src = [...repoTexts().keys()].filter(p => p.startsWith(join(REPO, 'src', '/')) && !/\.test\.ts$/.test(p));
    const hits = src.flatMap(path =>
      codeLines(path).flatMap(line =>
        MACHINE_TOOLS.filter(([re]) => re.test(line)).map(([, what]) => `${relative(REPO, path)}: ${what}: ${line.trim().slice(0, 100)}`),
      ),
    );
    expect(hits).toEqual([]);
  });
});

/**
 * THE AUTHOR'S LOCAL VCS (LOCAL_ONLY_TOOLS) IS NAMED NOWHERE IN THE HARNESS. USER RULING, 2026-10-27: it is the author's local tool, so
 * shipped code, prompts, scripts and AGENTS.md never name it — not even in a comment. A project
 * that uses it says so in its own guidance. Tests may keep fixtures; the seed recipe data names it once, as
 * the tool the audit (recipes/tool-audit.test.ts) keeps out of everything else.
 */
describe('no shipped file names the local VCS', () => {
  it('holds no local VCS name or jujutsu outside tests', () => {
    const shipped = [...repoTexts().keys()].filter(
      p =>
        (p.startsWith(join(REPO, 'src', '/')) || p.startsWith(join(REPO, 'scripts', '/')) || p === join(REPO, 'AGENTS.md')) &&
        !/\.test\.ts$|_test\.py$/.test(p) &&
        p !== join(REPO, 'src', 'tracker', 'recipes', 'seed.ts'),
    );
    const hits = shipped.flatMap(path =>
      repoTexts()
        .get(path)!
        .split('\n')
        .filter(line => new RegExp(`\\b(?:${LOCAL_VCS}|jujutsu)\\b`, 'i').test(line))
        .map(line => `${relative(REPO, path)}: ${line.trim().slice(0, 100)}`),
    );
    expect(hits).toEqual([]);
  });
});
