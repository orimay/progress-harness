/**
 * THE HOST'S OWN HEARTBEAT, for the watchdog outside VS Code (`scripts/harness-watchdog.mjs`).
 *
 * VS Code stops restarting an extension host killed three times in a few minutes, and nothing
 * inside the window can report that: the code that would is the code that died. Workers it left
 * running keep `.guide/presence.json` fresh, so that file cannot tell a dead harness from a live
 * one. This file is stamped by the host alone.
 *
 * One file per host, `<dir>/<instance>.json`, rewritten every `HEARTBEAT_MS`. Removed only by
 * `deactivate` — a clean shutdown — so a host that is killed leaves its file to go stale, and the
 * watchdog alerts when the editor process (`editor`) is still alive with no fresh heartbeat for
 * the same workspace.
 */
import { mkdirSync, renameSync, rmSync, writeFileSync } from 'fs';
import { join } from 'path';

export const HEARTBEAT_MS = 30_000;

export interface Heartbeat {
  instance: string;
  /** The extension host's pid. */
  host: number;
  /** The process that spawned the host — the editor, which outlives a killed host. */
  editor: number;
  workspace: string;
  /** Epoch ms of the last stamp. */
  at: number;
}

/** Start stamping; returns the stop function, which also removes the file. */
export function startHeartbeat(dir: string, instance: string, workspace: string): () => void {
  const file = join(dir, `${instance}.json`);
  const stamp = (): void => {
    const beat: Heartbeat = { instance, host: process.pid, editor: process.ppid, workspace, at: Date.now() };
    try {
      mkdirSync(dir, { recursive: true });
      writeFileSync(`${file}.tmp`, JSON.stringify(beat));
      renameSync(`${file}.tmp`, file);
    } catch {
      // A missed stamp only makes the watchdog look sooner; it must never break the host.
    }
  };
  // The first stamp in a callback of its own: in activation's one long block it was 32 ms of disk
  // writes (harness.log, 2026-10-10).
  const first = setImmediate(stamp);
  const timer = setInterval(stamp, HEARTBEAT_MS);
  timer.unref();
  return () => {
    clearImmediate(first);
    clearInterval(timer);
    rmSync(file, { force: true });
  };
}
