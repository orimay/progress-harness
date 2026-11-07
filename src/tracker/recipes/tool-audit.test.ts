import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';

const SRC = join(import.meta.dirname, '../..');
const RECIPES = join(SRC, 'tracker/recipes');
const TOOL = /\b(vitest|npx|pnpm|yarn|tsc|bun|vpx|npm (?:test|run))\b|pnpm-workspace|\.bun\//;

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
    expect(hits('// npx here\n/* vitest\n * tsc */\nx(); // bun')).toEqual([]);
    expect(hits("glob('src/**/*.ts'); run('npx')")).toEqual([1]);
  });

  it('no known tool name in src/ outside recipe data', () => {
    const found = files(SRC).flatMap(f =>
      hits(readFileSync(f, 'utf8')).map(n => `${relative(SRC, f)}:${n}`),
    );
    expect(found).toEqual([]);
  });
});
