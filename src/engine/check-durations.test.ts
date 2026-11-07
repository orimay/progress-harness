import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { checkEta, recordDuration } from './check-durations.ts';
import { useTestTimeout } from './test-timeout.ts';

useTestTimeout();

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });
function store(): string {
  const d = mkdtempSync(join(tmpdir(), 'guide-durations-'));
  dirs.push(d);
  return join(d, 'durations.json');
}

describe('check durations', () => {
  it('no history gives no ETA', () => {
    expect(checkEta(store(), 'k', 'v1')).toBeUndefined();
  });

  it('11 recorded durations keep 10, median returned', () => {
    const f = store();
    // first one (1000) must fall out; the rest 1..10 → median 5.5
    recordDuration(f, 'k', 'v1', 1000);
    for (let i = 1; i <= 10; i++) recordDuration(f, 'k', 'v1', i);
    expect(checkEta(f, 'k', 'v1')).toBe(5.5);
  });

  it('odd count gives middle value; keys are separate', () => {
    const f = store();
    for (const ms of [30, 10, 20]) recordDuration(f, 'a', 'v1', ms);
    recordDuration(f, 'b', 'v1', 99);
    expect(checkEta(f, 'a', 'v1')).toBe(20);
    expect(checkEta(f, 'b', 'v1')).toBe(99);
  });

  it('new recipe version starts fresh history', () => {
    const f = store();
    for (const ms of [100, 200, 300]) recordDuration(f, 'k', 'v1', ms);
    expect(checkEta(f, 'k', 'v2')).toBeUndefined();
    recordDuration(f, 'k', 'v2', 7);
    expect(checkEta(f, 'k', 'v2')).toBe(7);
    expect(checkEta(f, 'k', 'v1')).toBeUndefined();
  });
});
