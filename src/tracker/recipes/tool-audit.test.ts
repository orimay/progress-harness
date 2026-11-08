import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';
import { KNOWN_TOOLS, SEED } from './seed.ts';

const SRC = join(import.meta.dirname, '../..');
const RECIPES = join(SRC, 'tracker/recipes');
const TOOL = /\b(faketest|npx|pnpm|yarn|tsc|bun|vpx|npm (?:test|run))\b|pnpm-workspace|\.bun\//;

function files(dir: string): string[] {
  return readdirSync(dir).flatMap(name => {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) return p === RECIPES ? [] : files(p);
    return /\.tsx?$/.test(name) && !/\.test\.tsx?$/.test(name) ? [p] : [];
  });
}

function hits(text: string): number[] {
  // Line-based: a block-comment regex mis-reads globs like `src/**/*.ts` in strings.
  return text.split('\n').flatMap((line, i) => {
    const bare = line.replace(/^\s*(\/\/|\/\*|\*).*$/, '').replace(/\s\/\/ .*$/, '');
    return TOOL.test(bare) ? [i + 1] : [];
  });
}

describe('tool-name audit', () => {
  it('detector catches a name in code and ignores it in comments', () => {
    expect(hits("run('npx', [])")).toEqual([1]);
    expect(hits('// npx here\n/* faketest\n * tsc */\nx(); // bun')).toEqual([]);
    expect(hits("glob('src/**/*.ts'); run('npx')")).toEqual([1]);
  });

  it('no known tool name in src/ outside recipe data', () => {
    const found = files(SRC).flatMap(f =>
      hits(readFileSync(f, 'utf8')).map(n => `${relative(SRC, f)}:${n}`),
    );
    expect(found).toEqual([]);
  });
});

// Second audit: every file under src/ (tests and comments too) against the known tool names.
// Excluded: recipe seed data, and the runner's own wiring — `from '<runner>'` import lines and
// `@<runner>-environment` directives — which is infrastructure, not harness knowledge.
const NAMED = new RegExp(`\\b(${KNOWN_TOOLS.join('|')})\\b`, 'i');
const RUNNERS = SEED.testRunners.join('|');
const RUNNER_WIRING = new RegExp(`^\\s*import .* from '(${RUNNERS})';$|^\\s*(//|/\\*\\*?) @(${RUNNERS})-environment \\S+`);
const SEED_FILE = join(RECIPES, 'seed.ts');

function allFiles(dir: string): string[] {
  return readdirSync(dir).flatMap(name => {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) return allFiles(p);
    return /\.(tsx?|vue|mjs|cjs|js)$/.test(name) && p !== SEED_FILE ? [p] : [];
  });
}

function named(text: string): number[] {
  return text.split('\n').flatMap((line, i) => (NAMED.test(line.replaceAll(String.raw`\b`, ' ')) && !RUNNER_WIRING.test(line) ? [i + 1] : []));
}

describe('known tool names audit', () => {
  it('detector flags a name anywhere, but not the runner import or environment directive', () => {
    const [tool] = SEED.testRunners;
    expect(named(`// uses ${tool} here`)).toEqual([1]);
    expect(named(`run('${tool.toUpperCase()}')`)).toEqual([1]);
    expect(named(`import { it } from '${tool}';\n// @${tool}-environment node`)).toEqual([]);
    expect(named(`import { x } from './${tool}.ts';`)).toEqual([1]);
    expect(named(`${tool}er`)).toEqual([]);
  });

  it('no known tool name anywhere in src/ outside recipe seed data', () => {
    const found = allFiles(SRC).flatMap(f =>
      named(readFileSync(f, 'utf8')).map(n => `${relative(SRC, f)}:${n}`),
    );
    expect(found).toEqual([]);
  });
});

// Third audit, by SHAPE, not by name (user ruling 2026-11-08: prompts name no real tool; sources
// change, so a hand-kept list always lags). Prompt text = the worker/validator brief strings in
// harness.ts (comments stripped) and the worker agent file. Flagged: a code span holding a command
// line (word, then a `-x` / `--flag` argument) and any `--flag` anywhere. KNOWN_TOOLS stays second.
const HARNESS = readFileSync(join(SRC, 'extension/harness.ts'), 'utf8');
const BRIEF = HARNESS.slice(HARNESS.indexOf('  const roleLine ='), HARNESS.indexOf('  const taskPart ='))
  .replace(/\/\*[\s\S]*?\*\//g, '')
  .replace(/^\s*\/\/.*$/gm, '');
const WORKER_MD = readFileSync(join(SRC, 'agents/guide-worker.md'), 'utf8');
// Allowed command words: the harness's own CLI and POSIX shell utilities — same on every project.
const OWN_OR_POSIX = /^`(guide|timeout|sh|kill|sleep|tail|grep|sed|mktemp|test)\b/;
const CMD_SPAN = /`[a-z][\w.-]*(?: [^`]*)? --?[a-z][\w-]*[^`]*`/g;
const LONG_FLAG = /(?:^|[\s(`])--[a-z][\w-]+/;

function shapes(text: string): string[] {
  // Template literals escape their backticks; unescape so code spans pair up.
  return text.replaceAll('\\`', '`').split('\n').flatMap(line => {
    const spans = (line.match(CMD_SPAN) ?? []).filter(span => !OWN_OR_POSIX.test(span));
    const bare = line.replace(/`[^`]*`/g, '').replace(new RegExp(`\\b${OWN_OR_POSIX.source.slice(2)}[^\`'"]*`, 'g'), '');
    const flag = bare.match(LONG_FLAG)?.[0].trim();
    const name = line.match(NAMED)?.[0];
    return [...spans, ...(flag ? [flag] : []), ...(name ? [name] : [])];
  });
}

describe('command shapes in prompt text', () => {
  it('detector flags an unknown tool by shape alone, and leaves prose alone', () => {
    expect(shapes("'iterate with `zork check --touched` while fixing'")).toHaveLength(1);
    expect(shapes("'wait: `timeout 240 sh -c \"sleep 5\"`'")).toEqual([]);
    expect(shapes("'never pass --fast to it'")).toHaveLength(1);
    expect(shapes("'run only the tests covering files you changed; re-run once, e.g. after a fix'")).toEqual([]);
  });

  it('brief strings hold no command shape', () => {
    expect(BRIEF.length).toBeGreaterThan(5000);
    expect(shapes(BRIEF)).toEqual([]);
  });

  it('worker agent file holds no command shape', () => {
    expect(shapes(WORKER_MD)).toEqual([]);
  });
});
