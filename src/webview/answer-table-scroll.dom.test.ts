// @vitest-environment happy-dom
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { cleanup, render, screen } from '@testing-library/vue';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

vi.stubGlobal('acquireVsCodeApi', () => ({ postMessage: () => {} }));

const { default: NoteCard } = await import('./components/NoteCard.vue');

/**
 * USER, 2026-10-27 (note nij92h6): a wide table in an answer overflowed the card. It should scroll
 * sideways instead, and never break a cell inside a word or a timestamp like `2026-10-25 10:48`.
 */

const ANSWER = [
  'Trial result:',
  '',
  '| effort | window (UTC) | runs |',
  '|---|---|---|',
  '| medium | 2026-10-24 10:48 to 2026-10-25 10:48 | 209 |',
  '| low | 2026-10-25 11:07 to 2026-10-26 11:07 | 208 |',
].join('\n');

beforeAll(() => {
  const style = document.createElement('style');
  style.textContent = readFileSync(resolve(import.meta.dirname, 'style.css'), 'utf8');
  document.head.appendChild(style);
});

afterEach(cleanup);

const showAnswer = (answer: string) => render(NoteCard, { props: { note: { id: 'n0000t1', ask: 'q', answer } } });

describe('a table in an answer', () => {
  it('sits in a box that scrolls sideways', () => {
    showAnswer(ANSWER);
    const table = screen.getByRole('table');
    const box = table.parentElement!;
    expect(getComputedStyle(box).overflowX).toBe('auto');
    expect(box.contains(screen.getByText('Trial result:'))).toBe(false);
  });

  it('keeps every cell on one line', () => {
    showAnswer(ANSWER);
    const cells = [...screen.getByRole('table').querySelectorAll('th, td')];
    expect(cells).toHaveLength(9);
    for (const cell of cells) expect(getComputedStyle(cell).whiteSpace).toBe('nowrap');
    expect(screen.getByText('2026-10-24 10:48 to 2026-10-25 10:48').tagName).toBe('TD');
  });

  it('gives each of two tables its own scroll box', () => {
    showAnswer(`${ANSWER}\n\nmore\n\n${ANSWER}`);
    const [a, b] = screen.getAllByRole('table');
    expect(a.parentElement).not.toBe(b.parentElement);
    expect(getComputedStyle(b.parentElement!).overflowX).toBe('auto');
  });

  it('leaves prose outside tables free to wrap', () => {
    showAnswer('just a long sentence of prose');
    expect(getComputedStyle(screen.getByText('just a long sentence of prose')).whiteSpace).not.toBe('nowrap');
  });
});
