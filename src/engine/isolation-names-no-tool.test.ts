/**
 * Guard: the lane-isolation feature names no real tool. The harness only runs the project's
 * recipe; a version-control or copy tool named in its code or in prompt text about it would
 * tie lanes to one tool.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { KNOWN_TOOLS } from '../tracker/recipes/seed.ts';
import { useTestTimeout } from './test-timeout.ts';

useTestTimeout();
const SRC = join(__dirname, '..');
// Built from the recipe seed's known tools, so this guard never spells one itself (tool-audit).
const TOOL = new RegExp(
  `\\b(${[...KNOWN_TOOLS, 'hg', 'fossil', 'cp', 'ditto', 'tar', 'ln', 'worktree', 'clonefile', 'reflink'].join('|')})\\b`,
);
const VCS = KNOWN_TOOLS[0];
/** Whole files that are the feature. */
const FEATURE = [
  'engine/isolation-recipe.ts',
  'engine/lane-pool.ts',
  'engine/parallel-guard.ts',
  'engine/parallel-brief.ts',
  'tracker/parallel-page.ts',
  'extension/weave-review.ts',
  'extension/task-supervisor.ts',
  'tracker/changed-files.ts',
  'tracker/guides.ts',
];
/** Lines anywhere else that talk about the feature (prompts, docs strings). */
const MENTION = /weav|parallel lane|isolation[ -]recipe|GUIDE_SPACE|GUIDE_SOURCE|recipe space/i;

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap(e => {
    const p = join(dir, e.name);
    if (e.isDirectory()) return sources(p);
    return /\.(ts|vue|md)$/.test(e.name) && !/\.test\./.test(e.name) ? [p] : [];
  });
}

export function toolHits(text: string, whole: boolean): string[] {
  return text
    .split('\n')
    .map((l, i) => ({ l, i }))
    .filter(({ l }) => (whole || MENTION.test(l)) && TOOL.test(l))
    .map(({ l, i }) => `${i + 1}: ${l.trim()}`);
}

describe('lane isolation names no real tool', () => {
  it('feature code and prompts about it are tool-free', () => {
    const hits = sources(SRC).flatMap(f => {
      const rel = f.slice(SRC.length + 1);
      return toolHits(readFileSync(f, 'utf8'), FEATURE.includes(rel)).map(h => `${rel}:${h}`);
    });
    expect(hits).toEqual([]);
  });

  it('catches a tool name put into feature code', () => {
    expect(toolHits(`const a = 1;\nrunStep('${VCS} worktree add')`, true)).toHaveLength(1);
  });

  it('catches a tool name in a prompt line about the recipe', () => {
    expect(toolHits(`'make isolation recipe with ${VCS} workspace'`, false)).toHaveLength(1);
  });

  it('ignores tool names in lines unrelated to the feature', () => {
    expect(toolHits(`'commit with ${VCS}'`, false)).toEqual([]);
  });
});

describe('weave and parallel brief are under the guard', () => {
  it('catches a tool name in a prompt line about the weave', () => {
    expect(toolHits(`'weaver settles it with ${VCS} rebase'`, false)).toHaveLength(1);
  });
});
