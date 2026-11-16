import { mkdirSync } from 'node:fs';
import { join } from 'node:path';

/**
 * The stuck control folder under the host's state dir, created and exported as
 * `GUIDE_STUCK_CONTROL_DIR` so every check runner the host spawns (through workers and `guide`)
 * lists its live run there and obeys the board's `overrule` / `stop`.
 */
export function stuckControlDir(stateDir: string, env: NodeJS.ProcessEnv = process.env): string {
  const dir = join(stateDir, 'stuck-control');
  mkdirSync(dir, { recursive: true });
  env.GUIDE_STUCK_CONTROL_DIR = dir;
  return dir;
}
