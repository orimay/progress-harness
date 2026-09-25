import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * THE SUPERVISOR'S FINDING REACHES THE TRACKER — source-level, because `index.ts` imports `vscode`
 * (same shape as `add-context-intent.test.ts`). The judge has no `guide` of its own, so a finding it
 * writes is only real if the host parks it, on both rulings the judge makes.
 */
describe('the supervisor finding is parked by the host', () => {
  const host = readFileSync(join(import.meta.dirname, 'index.ts'), 'utf8');

  it("goes through the tracker's park page", () => {
    expect(host).toContain("page: 'park',");
    expect(host).toContain('kind: finding.kind,');
  });

  it('is applied on a silence ruling and on an exit ruling', () => {
    const calls = host.match(/await parkSupervisorFinding\(s, lane, taskId, verdict\.finding\);/g);
    expect(calls).toHaveLength(2);
  });

  // A loop is a sequence of RUNS, so a memory cleared at the end of each run dedups nothing: on
  // 2026-09-26 one task's ~100 rulings filed 62 findings. See `finding-ledger.ts`.
  it('is filed once per task for the whole session, not once per run', () => {
    expect(host).toContain(
      'if (!finding || !s.findingLedger.claim(lane, taskId, finding.text)) return;',
    );
    expect(host).not.toContain('supervisorFindings');
  });
});
