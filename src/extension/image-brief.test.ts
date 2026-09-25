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
    expect(rule).toContain('`bin/playwright-cli snapshot`');
    expect(rule).toContain('`bin/playwright-cli eval');
  });

  it('allows one look at a genuinely visual question, logged and never re-read', () => {
    expect(rule).toContain('look at it ONCE, log what it shows as a [finding]');
    expect(rule).toContain('never Read the same image twice');
  });

  it('is in the fresh, resume and validator briefs', () => {
    expect(harness.match(/^\s+imageRule,$/gm)?.length).toBe(3);
  });
});
