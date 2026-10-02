import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * Switching folders is the user's own click, not news: the activity feed showed "board switched to
 * <dir>" after every switch (user, 2026-10-01). The switch still goes to the output log.
 */
describe('the host wiring', () => {
  const host = readFileSync(join(__dirname, 'index.ts'), 'utf8');
  const body = (fn: string) => host.slice(host.indexOf(fn), host.indexOf('\n}\n', host.indexOf(fn)));

  it('switching folders adds nothing to the activity feed', () => {
    const select = body('async function selectTrackerRoot');
    expect(select).toContain('board switched to');
    expect(select).not.toContain('activity.record');
  });
});
