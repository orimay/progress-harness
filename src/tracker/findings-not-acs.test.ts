// oxlint-disable typescript/require-await -- same reason as ac-page.test.ts: the port is async.
import type { Surreal } from 'surrealdb';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ArgvKind } from './argv.ts';
import { createMemDb } from './db/engine.ts';
import { runStep } from './step.ts';

/** An investigation finding or note is task context, never an AC — said where ACs are written. */

const ROOT = mkdtempSync(join(tmpdir(), 'harness-findings-not-acs-'));

async function help(db: Surreal, topic: string): Promise<string> {
  const out: string[] = [];
  const log = vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
    out.push(args.map(a => String(a)).join(' '));
  });
  await runStep(db, JSON.stringify({ help: topic }), ArgvKind.requests);
  log.mockRestore();
  return out.join('\n');
}

const NOT_AC = /finding[^\n]*(NOT AC|never AC|not context or finding)|not context or finding/i;

describe('findings are not ACs', () => {
  let db: Surreal;

  beforeEach(async () => {
    process.env.GUIDE_PROJECT_ROOT = ROOT;
    ({ db } = await createMemDb());
  });

  afterEach(async () => {
    await db.close();
    vi.restoreAllMocks();
  });

  it.each(['triage', 'extract', 'capture'])('%s help says a finding is not an AC', async topic => {
    const text = await help(db, topic);
    expect(text).toMatch(NOT_AC);
    expect(text).toMatch(/discovery|enrich/);
  });

  it('worker brief, where it tells workers to add ACs, says a finding or note is not one', () => {
    const harness = readFileSync(join(import.meta.dirname, '../extension/harness.ts'), 'utf8');
    const rule = harness.slice(harness.indexOf('const criteriaRule'), harness.indexOf('NEVER drop criterion'));
    expect(rule).toMatch(/finding or note is NOT AC/);
    expect(rule).toMatch(/\{"page":"discovery"\}/);
  });
});
