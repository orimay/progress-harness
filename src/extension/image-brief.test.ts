import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * A WORKER READS PAGES AS TEXT. Task dwzldgw2sjyfb8x7uw9r: image Reads were 7.4% of a week's
 * spend, ~28K tokens per PNG kept for the rest of the session. Same source-reading shape as
 * `park-brief.test.ts`, because `harness.ts` imports `vscode`.
 */
const harness = readFileSync(join(import.meta.dirname, 'harness.ts'), 'utf8');

describe('the task worker brief bans screenshot reads', () => {
  const rule = /const imageRule =([\s\S]*?);\n/.exec(harness)?.[1] ?? '';

  it('forbids Read on a produced screenshot and names the text dump instead', () => {
    expect(rule).toContain('Do NOT Read a .png/.jpg');
    expect(rule).toContain('accessibility tree or DOM text');
  });

  // USER RULING, 2026-09-28: which browser tool a project has is the project's to say; the brief
  // names none.
  it('names no browser tool', () => {
    expect(rule).not.toMatch(/playwright|puppeteer|bin\//);
  });

  // USER NOTE, 2026-09-26: an image is read once, with the task in mind, and everything the work
  // needs from it is stored as text; later looks go to that text. Prompt only, no hook: a worker
  // that really needs the pixels again must still be able to read them.
  it('allows one look, extracting everything as a [finding] keyed by the path', () => {
    expect(rule).toContain('look at it ONCE');
    expect(rule).toContain('EVERY detail the task needs');
    expect(rule).toContain('[finding] that starts with the image path');
  });

  it('sends a later look to the logged text first, and allows a re-read only for a gap', () => {
    expect(rule).toContain('BEFORE you Read any image, search the work log for its path');
    expect(rule).toContain('Re-read it only for a question that text cannot answer');
  });

  it('is in the fresh, resume and validator briefs', () => {
    expect(harness.match(/^\s+imageRule,$/gm)?.length).toBe(3);
  });
});
