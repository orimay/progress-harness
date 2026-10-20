// @vitest-environment happy-dom
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { cleanup, render, screen } from '@testing-library/vue';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { parse } from 'vue/compiler-sfc';
import type { BoardTask } from '../shared/protocol.ts';

vi.stubGlobal('acquireVsCodeApi', () => ({ postMessage: () => {} }));
const { default: TaskRow } = await import('./components/TaskRow.vue');

/**
 * USER REPORT (msg jyw6a5jbobv24rnddzy9): "wake blocked task button has no title (tooltip on
 * hover). All icon-only buttons should have it". A glyph alone (⏰ ▶ ✓ ⏸ ↑) says nothing until
 * hovered, so every button with no readable text must carry a `title`.
 */

type Node = {
  type: number;
  tag?: string;
  content?: string;
  props?: { type: number; name: string; arg?: { content: string }; value?: { content: string } }[];
  children?: Node[];
  loc: { start: { line: number } };
};

const ELEMENT = 1;
const TEXT = 2;
const INTERPOLATION = 5;
const ATTRIBUTE = 6;
const DIRECTIVE = 7;

/** Readable text: a letter or digit written in the template, or a `{{ }}` that renders words. */
const hasText = (n: Node): boolean =>
  (n.type === TEXT && /[\p{L}\p{N}]/u.test(n.content ?? '')) ||
  n.type === INTERPOLATION ||
  (n.children ?? []).some(hasText);

const isButton = (n: Node) =>
  n.tag === 'button' ||
  (n.props ?? []).some(p => p.type === ATTRIBUTE && p.name === 'role' && p.value?.content === 'button');

const hasTitle = (n: Node) =>
  (n.props ?? []).some(
    p =>
      (p.type === ATTRIBUTE && p.name === 'title') ||
      (p.type === DIRECTIVE && p.name === 'bind' && (!p.arg || p.arg.content === 'title')),
  );

/** `file:line` of every icon-only button in an SFC source that has no title. */
function untitledIconButtons(source: string, file: string): string[] {
  const out: string[] = [];
  const walk = (n: Node) => {
    if (n.type === ELEMENT && isButton(n) && !hasText(n) && !hasTitle(n)) out.push(`${file}:${n.loc.start.line}`);
    (n.children ?? []).forEach(walk);
  };
  const ast = parse(source).descriptor.template?.ast as Node | undefined;
  if (ast) walk(ast);
  return out;
}

const here = dirname(fileURLToPath(import.meta.url));
const sfcs = [
  ...readdirSync(join(here, 'components'))
    .filter(f => f.endsWith('.vue'))
    .map(f => join('components', f)),
  'App.vue',
];

afterEach(cleanup);

describe('icon-only buttons carry a hover title', () => {
  it('every icon-only button in the webview has a title', () => {
    expect(sfcs.length).toBeGreaterThan(10);
    const missing = sfcs.flatMap(f => untitledIconButtons(readFileSync(join(here, f), 'utf8'), f));
    expect(missing).toEqual([]);
  });

  it('flags a glyph button with no title, and one whose only child is a bare icon', () => {
    const sfc = `<template><div>
      <button type="button" aria-label="Wake">⏰</button>
      <button type="button"><span aria-hidden="true">↑</span></button>
    </div></template>`;
    expect(untitledIconButtons(sfc, 'x.vue')).toEqual(['x.vue:2', 'x.vue:3']);
  });

  it('passes a glyph button with a static or bound title, and a button with words', () => {
    const sfc = `<template><div>
      <button title="Wake now">⏰</button>
      <button :title="t">▶</button>
      <button>Save</button>
      <button>{{ label }}</button>
    </div></template>`;
    expect(untitledIconButtons(sfc, 'x.vue')).toEqual([]);
  });

  it('flags a role="button" element and a :title-less button that binds something else', () => {
    const sfc = `<template><div>
      <span role="button" tabindex="0">✕</span>
      <button :aria-label="a" :disabled="b">✓</button>
    </div></template>`;
    expect(untitledIconButtons(sfc, 'x.vue')).toEqual(['x.vue:2', 'x.vue:3']);
  });

  it('the wake button on a blocked, deferred task shows a title on hover', () => {
    const task: BoardTask = {
      id: 'b10ck3dtask00000000',
      ask: 'Waits on another task',
      state: 'blocked',
      deferred: { until: new Date(Date.now() + 86_400_000).toISOString(), reason: 'x' },
    };
    render(TaskRow, { props: { task, send: () => {} } });
    const wake = screen.getByRole('button', { name: /^Wake deferred task now/ });
    expect(wake.getAttribute('title')).toMatch(/^Wake this task now/);
  });
});
