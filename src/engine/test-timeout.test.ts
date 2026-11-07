import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
/**
 * Spec for `test-timeout.ts` — in the vendored copy the module is a no-op because faketest reads
 * `testTimeout` from its config, so the upstream bun `setDefaultTimeout` proof does not apply.
 * What still matters here is the structural guard: every vendored engine suite calls
 * `useTestTimeout()`, found rather than listed so a new one cannot slip in.
 */
import { describe, expect, it } from 'vitest';
import { TEST_TIMEOUT_MS } from './test-timeout.ts';

const ENGINE_ROOT = dirname(fileURLToPath(import.meta.url));

/** Every `.test.ts` suite in the vendored engine, found rather than listed. */
function engineSuites(): string[] {
  const found: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === 'node_modules' || entry.name.startsWith('.')) continue;
      const path = join(dir, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (entry.name.endsWith('.test.ts')) found.push(path);
    }
  };
  walk(ENGINE_ROOT);
  return found;
}

describe('vendored engine suite timeout — the config carries it, but suites still opt in', () => {
  it('is well above bun’s 5s default, so the vendored suites are no slower than upstream', () => {
    expect(TEST_TIMEOUT_MS).toBeGreaterThan(5_000);
  });

  it('every vendored engine suite calls useTestTimeout()', () => {
    const suites = engineSuites();
    expect(suites.length).toBeGreaterThan(5); // the walk really found them
    const missing = suites.filter(file => !readFileSync(file, 'utf8').includes('useTestTimeout()'));
    expect(
      missing.map(f => f.slice(ENGINE_ROOT.length + 1)),
      'call useTestTimeout() at the top of these suites',
    ).toEqual([]);
  });
});
