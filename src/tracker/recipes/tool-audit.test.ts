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
