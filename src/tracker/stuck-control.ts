/**
 * Board side of the stuck runner's control folder (`GUIDE_STUCK_CONTROL_DIR`, see stuck-runner.ts):
 * list each live run from its `<pid>.run` file, and write `overrule` / `stop` to `<pid>`.
 */
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export interface LiveRun {
  pid: number;
  cmd: string;
  cwd: string;
  startedAt: number;
}

export type LiveRunWord = 'overrule' | 'stop';

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** Live runs, oldest first. A `.run` file with a dead pid or unreadable body is skipped. */
export function listLiveRuns(dir: string): LiveRun[] {
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return [];
  }
  const runs: LiveRun[] = [];
  for (const n of names) {
    const m = /^(\d+)\.run$/.exec(n);
    if (!m) continue;
    const pid = Number(m[1]);
    if (!alive(pid)) continue;
    try {
      const b = JSON.parse(readFileSync(join(dir, n), 'utf8'));
      runs.push({ pid, cmd: String(b.cmd ?? ''), cwd: String(b.cwd ?? ''), startedAt: Number(b.startedAt) || 0 });
    } catch {}
  }
  return runs.sort((a, b) => a.startedAt - b.startedAt);
}

export function controlLiveRun(dir: string, pid: number, word: LiveRunWord): void {
  if (!Number.isInteger(pid) || pid <= 0) throw new Error(`bad pid ${pid}`);
  if (word !== 'overrule' && word !== 'stop') throw new Error(`bad word ${word}`);
  writeFileSync(join(dir, String(pid)), word);
}
