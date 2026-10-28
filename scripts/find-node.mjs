/** The first node >= MIN_MAJOR on this machine, or undefined. vitest 5 needs one: on node 16 it
 *  exits before collecting with `SyntaxError: The requested module 'node:os' does not provide an
 *  export named 'availableParallelism'`. Shared by `run-tests.mjs` and `link-node.mjs`. */
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

export const MIN_MAJOR = 20;

function majorOf(bin) {
  try {
    return Number(
      execFileSync(bin, ['-v'], { encoding: 'utf8' }).trim().replace(/^v/, '').split('.')[0],
    );
  } catch {
    return 0;
  }
}

export const candidates = [
  process.execPath,
  join(homedir(), '.vite-plus', 'bin', 'node'),
  '/opt/homebrew/bin/node',
  '/usr/local/bin/node',
];

export function findNode() {
  return candidates.find(bin => existsSync(bin) && majorOf(bin) >= MIN_MAJOR);
}
