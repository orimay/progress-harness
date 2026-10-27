/**
 * USER REPORT, 2026-10-27: a long line in a flow stop card ran out of the card and into the next
 * block. jsdom cannot lay out, so this reads what the card is drawn with: a card capped at the
 * height the layout spaces stops by, clipping what it holds, and every text row one line with an
 * ellipsis (the full text is in the card's title).
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const src = readFileSync(resolve(import.meta.dirname, 'components', 'FlowTab.vue'), 'utf8');
const slot = (name: string): string => {
  const m = new RegExp(`\\n\\s+${name}: ['\`]([^'\`]*)['\`]`).exec(src);
  if (!m) throw new Error(`no ${name} slot`);
  return m[1];
};

describe('a flow stop card keeps its text inside', () => {
  it('clips and caps the card at the layout card height', () => {
    expect(slot('card')).toMatch(/\boverflow-hidden\b/);
    expect(src).toMatch(/maxHeight: `\$\{layout\.height\}px`/);
  });

  it.each(['label', 'hint', 'also', 'workers'])('%s row is one line with an ellipsis', name => {
    expect(slot(name)).toMatch(/\btruncate\b/);
  });

  it('a row with no slot would fail, not pass', () => {
    expect(() => slot('nosuchslot')).toThrow();
  });
});
