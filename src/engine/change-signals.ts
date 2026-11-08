/**
 * Change signals of a running check: what moved in its process tree since the last sample.
 *
 * Stuck detection judges a run from these instead of a time cap. A run is progressing when any
 * progress signal moved (output bytes, file writes under its cwd, child count, network sockets,
 * recipe probe). CPU time is reported apart: CPU busy with every progress signal flat is the
 * shape of a spin, not of work.
 */

import { SEED } from '../tracker/recipes/seed.ts';
import { execFileSync } from '../shared/low-priority.ts';
import { readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';

export interface SamplerOptions {
  /** Root process of the check. */
  pid: number;
  /** Folder the check runs in; files written under it count as file writes. */
  cwd: string;
  /** Total bytes the check has written to stdout+stderr so far. */
  outputBytes?: () => number;
  /** Recipe progress probe: any value; a change between samples counts as progress. */
  probe?: () => unknown;
}

export interface Signals {
  outputBytes: number;
  /** Files under cwd modified since the previous sample. */
  fileWrites: number;
  /** Live descendants of the root process. */
  children: number;
  /** Open internet sockets across the tree. */
  network: number;
  /** Summed CPU seconds of the tree. */
  cpuTime: number;
  probe: unknown;
}

export interface SignalSnapshot {
  at: number;
  alive: boolean;
  signals: Signals;
  moved: Record<keyof Signals, boolean>;
  /** Tree used at least CPU_BUSY_SHARE of one core over the interval. */
  cpuBusy: boolean;
  /** Any progress signal (all but cpuTime) moved. */
  progressing: boolean;
}

const CPU_BUSY_SHARE = 0.2;
const SKIP_DIRS = new Set([...SEED.repoMarkers, 'node_modules']);

/** "M:SS.ss", "H:MM:SS.ss" or "D-HH:MM:SS" → seconds. */
function parseCpu(text: string): number {
  const [days, rest] = text.includes('-') ? text.split('-') : ['0', text];
  return rest.split(':').reduce((acc, part) => acc * 60 + Number(part), 0) + Number(days) * 86_400;
}

function tree(root: number): { pids: number[]; cpu: number } {
  let out = '';
  try {
    out = execFileSync('ps', ['-axo', 'pid=,ppid=,time='], { encoding: 'utf8' });
  } catch {
    return { pids: [], cpu: 0 };
  }
  const rows = out
    .trim()
    .split('\n')
    .map((l) => l.trim().split(/\s+/))
    .map(([pid, ppid, time]) => ({ pid: Number(pid), ppid: Number(ppid), cpu: parseCpu(time ?? '0') }));
  const inTree = new Set<number>();
  if (rows.some((r) => r.pid === root)) inTree.add(root);
  for (let grew = inTree.size > 0; grew; ) {
    grew = false;
    for (const r of rows) {
      if (!inTree.has(r.pid) && inTree.has(r.ppid)) {
        inTree.add(r.pid);
        grew = true;
      }
    }
  }
  const cpu = rows.filter((r) => inTree.has(r.pid)).reduce((s, r) => s + r.cpu, 0);
  return { pids: [...inTree], cpu };
}

function sockets(pids: number[]): number {
  if (pids.length === 0) return 0;
  try {
    const out = execFileSync('lsof', ['-nP', '-a', '-i', '-p', pids.join(',')], { encoding: 'utf8' });
    return Math.max(0, out.trim().split('\n').length - 1);
  } catch {
    return 0; // lsof exits 1 when nothing matches
  }
}

function writesSince(dir: string, since: number): number {
  let count = 0;
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return 0;
  }
  for (const e of entries) {
    const path = join(dir, e.name);
    if (e.isDirectory()) {
      if (!SKIP_DIRS.has(e.name)) count += writesSince(path, since);
    } else if (e.isFile()) {
      try {
        if (statSync(path).mtimeMs > since) count++;
      } catch {
        // removed between readdir and stat
      }
    }
  }
  return count;
}

export function createSampler(opts: SamplerOptions): { sample(): SignalSnapshot } {
  let prev: SignalSnapshot | null = null;
  const startedAt = Date.now();
  return {
    sample() {
      const at = Date.now();
      const { pids, cpu } = tree(opts.pid);
      const signals: Signals = {
        outputBytes: opts.outputBytes?.() ?? 0,
        fileWrites: writesSince(opts.cwd, prev?.at ?? startedAt),
        children: Math.max(0, pids.length - 1),
        network: sockets(pids),
        cpuTime: cpu,
        probe: opts.probe?.(),
      };
      const p = prev?.signals;
      const moved: SignalSnapshot['moved'] = {
        outputBytes: p !== undefined && signals.outputBytes !== p.outputBytes,
        fileWrites: p !== undefined && signals.fileWrites > 0,
        children: p !== undefined && signals.children !== p.children,
        network: p !== undefined && signals.network !== p.network,
        cpuTime: p !== undefined && signals.cpuTime > p.cpuTime,
        probe: p !== undefined && !Object.is(signals.probe, p.probe),
      };
      const wall = prev ? (at - prev.at) / 1000 : 0;
      const cpuBusy = p !== undefined && wall > 0 && (signals.cpuTime - p.cpuTime) / wall >= CPU_BUSY_SHARE;
      const progressing =
        moved.outputBytes || moved.fileWrites || moved.children || moved.network || moved.probe;
      prev = { at, alive: pids.length > 0, signals, moved, cpuBusy, progressing };
      return prev;
    },
  };
}
