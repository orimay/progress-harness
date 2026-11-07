import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { slow } from '../test-scale.ts';

/**
 * WHO gave a zero-work verdict, and WHY (task 2lbdtfvslfwx6cmsge1u).
 *
 * MEASURED 2026-09-09 on task xd0zgmz4bs20yd4nnght: `{"acs":[],"no_work":true}` stamped
 * `processed_at` + `addressed_at` and wrote NOTHING else, so the row of a message legitimately
 * dispositioned was byte-identical to the row of a message consumed by any other means. Two
 * genuine user messages were reasoned about for three passes on that basis, and survived only in
 * a worker's transcript.
 *
 * So the assertions here read DB FIELDS off the `MESSAGES_JSON` dump, never the wording alone: a
 * spec that asserts only prose stayed green through the whole incident.
 */

const CLI = join(dirname(fileURLToPath(import.meta.url)), 'cli-main.ts');
const SPAWN_TIMEOUT_MS = slow(25_000);
const TEST_TIMEOUT_MS = slow(30_000);

/** An empty project folder, so the spawned CLI never adopts the developer's real repo/transcript. */
const ISOLATED_ROOT = mkdtempSync(join(tmpdir(), 'harness-nowork-root-'));
mkdirSync(join(ISOLATED_ROOT, '.guide'), { recursive: true });

function writeSeed(tasks: unknown[]): string {
  const dir = mkdtempSync(join(tmpdir(), 'harness-nowork-seed-'));
  const path = join(dir, 'seed.json');
  writeFileSync(path, JSON.stringify(tasks));
  return path;
}

function step(requests: string[], seed: unknown[]) {
  return spawnSync('bun', [CLI, 'step', ...requests], {
    encoding: 'utf8',
    timeout: SPAWN_TIMEOUT_MS,
    env: {
      ...process.env,
      GUIDE_ENGINE: 'mem',
      GUIDE_EMBEDDER: 'zero',
      GUIDE_PROJECT_ROOT: ISOLATED_ROOT,
      GUIDE_SEED: writeSeed(seed),
    },
  });
}

interface DumpedMessage {
  id: string;
  text: string;
  processed_at?: string;
  addressed_at?: string;
  verdict_reason?: string;
  verdict_by?: string;
}

function message(stdout: string, sid: string): DumpedMessage {
  const line = stdout.split('\n').find(l => l.startsWith('MESSAGES_JSON:'));
  if (!line) throw new Error(`no MESSAGES_JSON line in stdout:\n${stdout}`);
  const rows = JSON.parse(line.slice('MESSAGES_JSON:'.length)) as DumpedMessage[];
  const found = rows.find(m => m.id === `message:${sid}`);
  if (!found) throw new Error(`no message:${sid} in dump:\n${stdout}`);
  return found;
}

const CARRIER = { title: 'Seed carrier task', summary: 'carries unlinked messages' };

const ONE_QUEUED = [
  { ...CARRIER, fixedMessages: [{ id: 'msgverdict1', text: 'thanks, that looks right' }] },
];

describe('a zero-work verdict records who gave it and why', () => {
  it(
    'refuses {"acs":[],"no_work":true} that states no reason, and consumes nothing',
    () => {
      const result = step(
        ['{"page":"triage","message":"msgverdict1","acs":[],"no_work":true,"role":"triage"}'],
        ONE_QUEUED,
      );

      expect(result.status).toBe(1);
      expect(result.stdout).toContain('reason');
      // THE POINT: a refusal that still consumed the message would be the same loss under a
      // better error message.
      const row = message(result.stdout ?? '', 'msgverdict1');
      expect(row.processed_at).toBeUndefined();
      expect(row.addressed_at).toBeUndefined();
    },
    TEST_TIMEOUT_MS,
  );

  it(
    'stores the reason and NAMES the lane when the verdict carries one',
    () => {
      const result = step(
        [
          '{"page":"triage","message":"msgverdict1","acs":[],"no_work":true,' +
            '"reason":"acknowledgement of a landed fix - no outcome is owed","role":"triage"}',
        ],
        ONE_QUEUED,
      );

      expect(result.status).toBe(0);
      const row = message(result.stdout ?? '', 'msgverdict1');
      expect(row.processed_at).toBeDefined();
      expect(row.addressed_at).toBeDefined();
      expect(row.verdict_reason).toContain('no outcome is owed');
      // WHO: the lane that made the verdict is on the row, not only in a transcript.
      expect(row.verdict_by).toBeDefined();
      expect(row.verdict_by).toContain('triage');
    },
    TEST_TIMEOUT_MS,
  );

  it(
    'a message consumed with NO verdict is told apart from a verdicted one by verdict_by',
    () => {
      const seed = [
        {
          ...CARRIER,
          fixedMessages: [
            { id: 'msgverdict1', text: 'thanks, that looks right' },
            { id: 'msgconsume2', text: 'a re-ask of work that already exists somewhere' },
          ],
        },
      ];
      const result = step(
        [
          // Consumed WITHOUT a verdict: processed + addressed, nothing judged.
          '{"page":"triage","message":"msgconsume2","covered_by":"msgverdict1","role":"triage"}',
          // Legitimately dispositioned, with a stated reason.
          '{"page":"triage","message":"msgverdict1","acs":[],"no_work":true,' +
            '"reason":"acknowledgement only","role":"triage"}',
        ],
        seed,
      );

      expect(result.status).toBe(0);
      const verdicted = message(result.stdout ?? '', 'msgverdict1');
      const consumed = message(result.stdout ?? '', 'msgconsume2');
      // Both are out of the queue — the two timestamps CANNOT separate them, which is the bug.
      expect(verdicted.processed_at).toBeDefined();
      expect(consumed.processed_at).toBeDefined();
      expect(verdicted.addressed_at).toBeDefined();
      expect(consumed.addressed_at).toBeDefined();
      // `verdict_by` is the field that does separate them.
      expect(verdicted.verdict_by).toBeDefined();
      expect(consumed.verdict_by).toBeUndefined();
    },
    TEST_TIMEOUT_MS,
  );
});
