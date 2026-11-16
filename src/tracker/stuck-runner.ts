/**
 * Child process every probed check runs under (`probedSpawnSync`). It starts the command in its
 * own process group, passes its output through, and samples it through the stuck watch every
 * `flatMs`. Only a suspect run (signals flat while CPU busy, or far past its median) reaches the
 * judge; a "working" verdict keeps it alive and backs the next ask off.
 *
 * - Judge: shell command in `GUIDE_STUCK_JUDGE`, signal snapshot JSON on stdin, prints `stuck` or
 *   `working`. Unset → every suspect run is judged stuck.
 * - User: file `<GUIDE_STUCK_CONTROL_DIR>/<this pid>` holding `overrule` keeps the run alive
 *   whatever the judge says; `stop` stops it now. While it runs, `<pid>.run` in that folder holds
 *   `{cmd, cwd, startedAt}` so the board can list live runs; it is removed when the run ends.
 * - `GUIDE_STUCK_BACKOFF_MS` overrides the first backoff wait.
 */
import { spawn, spawnSync } from 'node:child_process';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createStuckWatch, type Verdict } from '../engine/stuck-watch.ts';
import { STUCK_EXIT, STUCK_MARK } from './stuck-probe.ts';

interface RunnerArg {
  file: string;
  args: string[];
  shell: boolean | string;
  cwd: string;
  flatMs: number;
}

function judgeBy(cmd: string | undefined, cwd: string, after: () => void) {
  return async (snap: unknown): Promise<Verdict> => {
    if (!cmd) return 'stuck';
    const r = spawnSync(cmd, { shell: true, cwd, input: JSON.stringify(snap), encoding: 'utf8' });
    after(); // the user may have overruled or stopped while the judge thought
    return /\bworking\b/i.test(r.stdout ?? '') ? 'working' : 'stuck';
  };
}

function readControl(): string {
  const dir = process.env.GUIDE_STUCK_CONTROL_DIR;
  if (!dir) return '';
  try {
    return readFileSync(join(dir, String(process.pid)), 'utf8').trim();
  } catch {
    return '';
  }
}

export function runWatched(o: RunnerArg): void {
  const c = spawn(o.file, o.args, { cwd: o.cwd, shell: o.shell, detached: true, stdio: ['inherit', 'pipe', 'pipe'] });
  const ctlDir = process.env.GUIDE_STUCK_CONTROL_DIR;
  const runFile = ctlDir ? join(ctlDir, `${process.pid}.run`) : '';
  if (runFile) {
    try {
      writeFileSync(runFile, JSON.stringify({ cmd: [o.file, ...o.args].join(' '), cwd: o.cwd, startedAt: Date.now() }));
    } catch {}
  }
  let bytes = 0;
  c.stdout!.on('data', (d: Buffer) => {
    bytes += d.length;
    process.stdout.write(d);
  });
  c.stderr!.on('data', (d: Buffer) => {
    bytes += d.length;
    process.stderr.write(d);
  });
  const killGroup = () => {
    try {
      process.kill(-c.pid!, 'SIGKILL');
    } catch {
      try {
        c.kill('SIGKILL');
      } catch {}
    }
  };
  let why = '';
  const backoff = Number(process.env.GUIDE_STUCK_BACKOFF_MS);
  const watch = createStuckWatch({
    pid: c.pid!,
    cwd: o.cwd,
    outputBytes: () => bytes,
    judge: judgeBy(process.env.GUIDE_STUCK_JUDGE, o.cwd, () => control()),
    backoffMs: Number.isFinite(backoff) && backoff > 0 ? backoff : undefined,
    stop: killGroup,
  });
  const control = () => {
    const say = readControl();
    if (say === 'overrule') watch.overrule();
    else if (say === 'stop' && !why) {
      why = 'stopped by the user';
      watch.userStop();
    }
  };
  let busy = false;
  const tick = async () => {
    if (busy) return;
    busy = true;
    control();
    const st = await watch.tick();
    if (st.verdict === 'stuck' && !why) why = `judged stuck: no progress for ${Math.round(o.flatMs / 1000)}s`;
    busy = false;
  };
  void tick();
  const t = setInterval(tick, o.flatMs);
  const ctl = setInterval(control, Math.min(1000, o.flatMs));
  c.on('exit', killGroup);
  for (const sig of ['SIGTERM', 'SIGINT', 'SIGHUP'] as const)
    process.on(sig, () => {
      killGroup();
      process.exit(143);
    });
  c.on('error', (e) => {
    process.stderr.write(String(e?.message));
    process.exitCode = 127;
  });
  c.on('close', (code) => {
    clearInterval(t);
    clearInterval(ctl);
    if (runFile) for (const f of [runFile, join(ctlDir!, String(process.pid))]) rmSync(f, { force: true });
    if (why) {
      process.stderr.write(`\n${STUCK_MARK} ${why} — stopped\n`);
      process.exitCode = STUCK_EXIT;
    } else if (process.exitCode === undefined) process.exitCode = code ?? 1;
  });
}

const arg = process.argv[2];
if (arg?.startsWith('{') && /stuck-runner\.(c?js|ts)$/.test(process.argv[1] ?? '')) runWatched(JSON.parse(arg));
