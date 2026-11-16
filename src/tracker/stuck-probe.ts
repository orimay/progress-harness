import type { SpawnSyncOptionsWithStringEncoding, SpawnSyncReturns } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from '../shared/low-priority.ts';

/**
 * STUCK VERDICT — the only thing that stops a check, sync, generator or pinned run besides a user
 * stop. A watchdog (`PROBE`, plain JS so a `node -e` script can run it too) starts the command in
 * its own process group and counts as progress any new output and any file change under its cwd.
 * Signals flat for `stuckMs()` → the group is killed, exit 124, a `[stuck verdict]` line is added.
 * CPU is deliberately NOT progress: a busy loop is exactly CPU spent with nothing to show.
 * A silent run that keeps writing files is left alone, however long it takes.
 */
export const STUCK_EXIT = 124;
export const STUCK_MARK = '[stuck verdict]';

/** Flat-signal threshold; `GUIDE_STUCK_MS` overrides the 10-minute default. */
export function stuckMs(): number {
  const v = Number(process.env.GUIDE_STUCK_MS);
  return Number.isFinite(v) && v > 0 ? v : 10 * 60_000;
}

/** argv[1] = JSON {file, args, shell, cwd, flatMs}. Output passes through to the probe's own. */
export const PROBE = [
  "const { spawn } = require('node:child_process');",
  "const fs = require('node:fs');",
  'const o = JSON.parse(process.argv[1]);',
  'let last = Date.now();',
  'const bump = () => { last = Date.now(); };',
  "const c = spawn(o.file, o.args, { cwd: o.cwd, shell: o.shell, detached: true, stdio: ['inherit', 'pipe', 'pipe'] });",
  "c.stdout.on('data', d => { bump(); process.stdout.write(d); });",
  "c.stderr.on('data', d => { bump(); process.stderr.write(d); });",
  'let w; try { w = fs.watch(o.cwd, { recursive: true }, bump); } catch {}',
  'let stuck = false;',
  'const t = setInterval(() => {',
  '  if (Date.now() - last < o.flatMs) return;',
  '  stuck = true;',
  "  try { process.kill(-c.pid, 'SIGKILL'); } catch { try { c.kill('SIGKILL'); } catch {} }",
  '}, Math.min(1000, Math.max(100, o.flatMs / 5)));',
  // Nothing outlives the check: leftovers die with the shell, the whole group with the probe.
  "const killGroup = () => { try { process.kill(-c.pid, 'SIGKILL'); } catch {} };",
  "c.on('exit', killGroup);",
  "for (const sig of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(sig, () => { killGroup(); process.exit(143); });",
  "c.on('error', e => { process.stderr.write(String(e && e.message)); process.exitCode = 127; });",
  "c.on('close', (code, sig) => {",
  '  clearInterval(t); if (w) w.close();',
  '  if (stuck) {',
  `    process.stderr.write('\\n${STUCK_MARK} no output and no file change for ' + Math.round(o.flatMs / 1000) + 's — stopped\\n');`,
  `    process.exitCode = ${STUCK_EXIT};`,
  '  } else if (process.exitCode === undefined) process.exitCode = code ?? 1;',
  '});',
].join('\n');

/** Node argv that starts `stuck-runner`: the bundled `.cjs` beside this file, else the source. */
function runnerArgv(): string[] {
  const here = dirname(fileURLToPath(import.meta.url));
  const built = join(here, 'stuck-runner.cjs');
  if (existsSync(built)) return [built];
  return ['--experimental-strip-types', '--no-warnings', join(here, 'stuck-runner.ts')];
}

/** JSON argument for `PROBE` and `stuck-runner`. */
export function probeArg(file: string, args: string[], cwd: string, shell?: boolean | string): string {
  return JSON.stringify({ file, args, shell: shell ?? false, cwd, flatMs: stuckMs() });
}

/**
 * Drop-in for `spawnSync(file, args, opts)` (or `(cmd, opts)` with `shell`) run under the probe.
 * A stuck verdict comes back as status 124 with `error.code === 'ESTUCK'`.
 */
export function probedSpawnSync(
  file: string,
  args: string[],
  opts: SpawnSyncOptionsWithStringEncoding,
): SpawnSyncReturns<string> {
  const cwd = String(opts.cwd ?? process.cwd());
  const r = spawnSync(process.execPath, [...runnerArgv(), probeArg(file, args, cwd, opts.shell)], {
    ...opts,
    shell: false,
  });
  if (r.status === STUCK_EXIT && (r.stderr ?? '').includes(STUCK_MARK)) {
    return { ...r, error: Object.assign(new Error('stuck'), { code: 'ESTUCK' }) };
  }
  return r;
}
