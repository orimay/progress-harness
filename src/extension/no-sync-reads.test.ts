import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * NO SYNC FILE READ ON THE HOST THREAD in the worker registry or the run watch. MEASURED 2026-10-14
 * (real-window startups, harness.log): on a starved machine the longest own block was a tiny sync
 * call — `openSync` of a worker's `stdout.log` in the output tail took 350 ms, the sync read of
 * `workers.json` 155 ms. Both files are read on every poll tick, so each read has to go through
 * `fs/promises`.
 *
 * The one `openSync` left is the spawn's stdio: those fds are handed to the child, never read here.
 */
const SYNC_READ = /\b(readFileSync|readSync|fstatSync|openSync)\(/;

function syncReads(file: string): string[] {
  return readFileSync(join(__dirname, file), 'utf8')
    .split('\n')
    .map((line, i) => `${i + 1}: ${line.trim()}`)
    .filter(line => SYNC_READ.test(line) && !line.includes('import '));
}

describe('sync file reads on the host thread', () => {
  it('none in the worker registry', () => {
    expect(syncReads('worker-registry.ts')).toEqual([]);
  });

  it('none in the run watch — only the spawn opens its stdio fds for the child', () => {
    const left = syncReads('agent-runtime.ts');
    expect(left.filter(l => !/openSync\((briefFile|stdoutFile|stderrFile), '[ra]'\)/.test(l))).toEqual([]);
  });

  // MEASURED 2026-10-16 (harness.log line 9477): `readFileSync` of the schema lock took 224 ms at
  // startup. The connect path's lock and holder files go through `fs/promises` too.
  it.each(['withSchemaLock', 'withDaemonLock', 'rememberedHolderServes'])('none in the tracker connect: %s', name => {
    const source = readFileSync(join(__dirname, '../tracker/db/daemon.ts'), 'utf8');
    const start = source.search(new RegExp(`function ${name}\\b`));
    expect(start).toBeGreaterThan(-1);
    const body = source.slice(start, source.indexOf('\n}\n', start));
    expect(body.split('\n').filter(l => /\b\w+Sync\(/.test(l))).toEqual([]);
  });
});
