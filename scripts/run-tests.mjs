#!/usr/bin/env node
// oxlint-disable typescript/no-unsafe-argument -- see below
// A dev-only .mjs script: it imports the BUILT bundle and drives it through a hand-made
// `vscode` stub, so every value here is `any` to the type-aware rules and every stub method
// is an empty noop on purpose. There are no types at this boundary to check against.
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

/** The suite's verdict must not depend on WHICH LANE ran it, for the same reason the node pick
 *  above exists: something ambient in the caller's environment deciding the answer.
 *
 *  Measured 2026-09-21: `harnessRole()` in `src/tracker/step.ts` reads `HARNESS_WORKER`, and for
 *  `validate` a task-less `start` answers with the validate lane's hard stop (exit 0) instead of the
 *  "no open leaf to start" refusal (exit 1). A test that spawns the CLI and inherits the caller's
 *  env therefore asserted a different exit status depending on who typed `npm test` —
 *  `HARNESS_WORKER=validate npm test` gave `1 failed | 1556 passed` where a plain run gave 1557
 *  passed, which is the worst possible shape for a gate: green for the worker, red for the
 *  validator checking the same tree.
 *
 *  Stripping it here only ever removes an accident. Every test that actually exercises a lane role
 *  sets `HARNESS_WORKER` itself (`lane-discipline.test.ts`, `answer-records-only.test.ts`) — and
 *  those two already delete it to get the no-role case, so they read the same either way.
 */
const { HARNESS_WORKER: _lane, ...parentEnv } = process.env;

const result = spawnSync(vitest, args, {
  stdio: 'inherit',
  env: { ...parentEnv, PATH: `${dirname(node)}:${process.env.PATH}` },
});
process.exit(result.status ?? 1);
