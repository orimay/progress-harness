#!/usr/bin/env node
/** `npm test` for this package, run so that the node first on PATH cannot decide whether the
 *  suite is runnable.
 *
 *  Measured 2026-09-19: `/usr/local/bin/node` is v16.20.2 and is first on PATH in a plain shell,
 *  and vitest 5 dies there before collecting anything —
 *    SyntaxError: The requested module 'node:os' does not provide an export named 'availableParallelism'
 *  — which reads exactly like the vendored tree being broken. It is not: the same command under
 *  node 22 passes. So this picks the first node >= 20 it can find and puts it in front of PATH for
 *  the vitest shim (which execs a bare `node`), instead of leaving that to the caller's shell.
 *
 *  Use it exactly like `vitest`: `npm test`, or `npm test -- src/tracker/triage-non-head.test.ts`.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const MIN_MAJOR = 20;
const here = dirname(fileURLToPath(import.meta.url));
const vitest = join(here, '..', 'node_modules', '.bin', 'vitest');

function majorOf(bin) {
  try {
    return Number(
      execFileSync(bin, ['-v'], { encoding: 'utf8' }).trim().replace(/^v/, '').split('.')[0],
    );
  } catch {
    return 0;
  }
}

const candidates = [
  process.execPath,
  join(homedir(), '.vite-plus', 'bin', 'node'),
  '/opt/homebrew/bin/node',
  '/usr/local/bin/node',
];
const node = candidates.find(bin => existsSync(bin) && majorOf(bin) >= MIN_MAJOR);

if (!node) {
  console.error(
    `run-tests: no node >= ${MIN_MAJOR} found (looked at ${candidates.join(', ')}).\n` +
      'vitest 5 needs one: on node 16 it exits before collecting with `SyntaxError: The requested\n' +
      "module 'node:os' does not provide an export named 'availableParallelism'`. Install node 22\n" +
      'or put one on PATH.',
  );
  process.exit(1);
}

const args = process.argv.slice(2);
if (!args.includes('run') && !args.includes('--watch')) args.unshift('run');

const result = spawnSync(vitest, args, {
  stdio: 'inherit',
  env: { ...process.env, PATH: `${dirname(node)}:${process.env.PATH}` },
});
process.exit(result.status ?? 1);
