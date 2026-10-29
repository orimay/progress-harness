import { dirname } from 'node:path';
import { describe, expect, it } from 'vitest';
import { registryPath, sharedStateDir } from './worker-registry.ts';

/** The suite must never touch the real window's `workers.json`: tests that spawn workers would
 *  leave dead entries (`ph-bg-log-*`, `task:a`) the live host then has to read past. */
describe('test state isolation', () => {
  it('points the worker registry away from the shared temp dir', () => {
    expect(dirname(registryPath())).not.toBe(sharedStateDir());
  });
});
