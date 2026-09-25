import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * A `stop` THE TRACKER WOULD NOT PARK STILL ENDS THE LOOP — source-level, because `index.ts`
 * imports `vscode` (same shape as `supervisor-finding-wiring.test.ts`). The lanes' half is tested
 * in `task-supervisor.test.ts` and `validate-supervisor.test.ts`; this is the host filling it.
 */
describe('a stop that could not be parked holds the task out of both lanes', () => {
  const host = readFileSync(join(import.meta.dirname, 'index.ts'), 'utf8');

  it('is recorded on both failure paths of the park', () => {
    const holds = host.match(/holdOut\(s, stop\.taskId, /g);
    expect(holds).toHaveLength(2);
  });

  it('is read by the task lane and the validate lane', () => {
    const reads = host.match(/heldOut: id => s\.heldOut\.has\(shortTaskId\(id\) \?\? id\),/g);
    expect(reads).toHaveLength(2);
  });
});
