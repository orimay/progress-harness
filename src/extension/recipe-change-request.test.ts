import { describe, expect, it } from 'vitest';
import { recipeChangeRequest } from './recipes-intent.ts';

describe('a recipe change asked in words', () => {
  it('names the recipe and folder, keeps the words verbatim, and asks for readable Markdown', () => {
    const t = recipeChangeRequest('guide:x', '/w/a', 'also run lint first\n- and `npm test`');
    expect(t).toContain('"guide:x"');
    expect(t).toContain('/w/a');
    expect(t.endsWith('also run lint first\n- and `npm test`')).toBe(true);
    expect(t).toMatch(/Markdown/);
    expect(t).toMatch(/numbered list/);
    expect(t).toMatch(/trial/);
  });

  it('says machine level for a machine-wide recipe', () => {
    expect(recipeChangeRequest('lint', '', 'x')).toContain('machine level');
  });
});
