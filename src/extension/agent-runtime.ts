/**
 * Agent-subprocess worker transport. Gets rid of the direct-LLM turn loop for production workers:
 * each worker is ONE subprocess running the official engine on this machine —
 *   - `claude -p --profile <P> --model <M>`          (Claude Code CLI; your signed-in subscription)
 *   - `opencode run --model <M>`                     (installed opencode CLI; its own auth)
 * which is the sanctioned way to use a Claude subscription (and the opencode way to use yours).
 * The agent reaches the vendored tracker through a `guide` PATH shim that executes
 * `dist/guide-cli.cjs`; every `guide step` call is tee'd to a log so the parent gate can read the
 * worker's last step page (and the task it started), exactly like the old subprocess harnesses.
 *
 * No secrets are handled here: the subprocess brings its own session/auth.
 */
import { spawn, type ChildProcess } from 'child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import type { EffortLevel, Profile } from '../shared/protocol.ts';
import { resolveExecutable } from './exec.ts';

export interface WorkerBrief {
  role: 'task' | 'triage' | 'validate';
  model: string;
  profile: Profile;
  /** Effort level passed to the CLI (claude `--effort <level>`, opencode `--variant
   *  <level>`); unset = the CLI's own default. */
  effort?: EffortLevel;
  brief: string;
  guideCliBin: string;
  nodeBin: string;
  projectRoot: string;
  timeoutMs: number;
  onChunk?: (chunk: string) => void;
}

export interface WorkerOutcome {
  /** Last `guide step` stdout the worker produced (its Step gateway page). */
  stepOut: string;
  /** Short task id captured from the worker's `{"page":"start",...}` call, for the validator. */
  workedTaskId?: string;
  code: number | null;
  canceled: boolean;
  durationMs: number;
  log: string[];
}

/** Spawn one worker subprocess with a fresh shim dir; resolves when it exits or times out. */
export function planWorker(brief: WorkerBrief): () => Promise<WorkerOutcome> {
  const dir = mkdtempSync(join(tmpdir(), 'ph-worker-'));
  const binDir = join(dir, 'bin');
  const stepLog = join(dir, 'steps.log');
  mkdirSync(binDir, { recursive: true });

  // `guide` shim: exec the standalone tracker CLI, tee raw step output to the step log so the
  // parent gate can read the worker's final step page after the subprocess exits.
  const shim = join(binDir, 'guide');
  writeFileSync(
    shim,
    [
      '#!/bin/sh',
      'if [ "$1" = "step" ]; then',
      '  out="$("$GUIDE_NODE_BIN" "$GUIDE_CLI_BIN" "$@" 2>&1)"; code=$?',
      '  printf \'# req %s\\n\' "$2" | base64 >> "$GUIDE_STEP_LOG"',
      '  printf "%s\\n" "$out" >> "$GUIDE_STEP_LOG"',
      "  printf '%s\\n' '--end--' >> \"$GUIDE_STEP_LOG\"",
      '  printf "%s\\n" "$out"',
      '  exit $code',
      'fi',
      'exec "$GUIDE_NODE_BIN" "$GUIDE_CLI_BIN" "$@"',
    ].join('\n'),
  );
  chmodSync(shim, 0o755);

  const env = {
    ...process.env,
    PATH: `${binDir}:${process.env.PATH ?? ''}`,
    GUIDE_CLI_BIN: brief.guideCliBin,
    GUIDE_NODE_BIN: brief.nodeBin,
    GUIDE_PROJECT_ROOT: brief.projectRoot,
    GUIDE_DB_DIR: brief.projectRoot,
    GUIDE_STEP_LOG: stepLog,
    HARNESS_WORKER: brief.role,
  };

  const { cmd, args } = workerCommand(brief);

  return () =>
    new Promise<WorkerOutcome>(resolve => {
      const started = Date.now();
      const log: string[] = [];
      let stdoutBuf = '';
      let child: ChildProcess | null = null;
      const timer = setTimeout(() => child?.kill('SIGKILL'), brief.timeoutMs);
      let settled = false;
      const finish = (patch: Partial<WorkerOutcome>) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        const { stepOut, workedTaskId } = readStepLog(stepLog);
        cleanup(dir);
        resolve({
          stepOut,
          workedTaskId,
          code: patch.code ?? null,
          canceled: patch.canceled ?? false,
          durationMs: Date.now() - started,
          log,
        });
      };

      try {
        child = spawn(cmd, args, { cwd: brief.projectRoot, env, stdio: ['pipe', 'pipe', 'pipe'] });
      } catch (err) {
        log.push(`spawn failed: ${err instanceof Error ? err.message : String(err)}`);
        finish({ code: null, canceled: true });
        return;
      }

      child.stdin?.end(brief.brief + '\n');
      child.stdout?.on('data', (d: Buffer) => {
        const s = d.toString();
        stdoutBuf += s;
        if (stdoutBuf.length > 200_000) stdoutBuf = stdoutBuf.slice(-200_000);
        brief.onChunk?.(s);
      });
      child.stderr?.on('data', (d: Buffer) => {
        const s = d.toString();
        log.push('stderr: ' + s.split('\n').slice(0, 4).join('\n'));
      });
      child.on('error', err => {
        log.push(`worker error: ${err.message}`);
        finish({ code: null, canceled: true });
      });
      child.on('close', code => {
        finish({ code, canceled: false });
      });
    });
}

/** The exact command line one worker runs as. Exported so the assembled argv can be inspected
 *  (and asserted on) rather than re-derived by a copy of this function. */
export function workerCommand(brief: WorkerBrief): { cmd: string; args: string[] } {
  if (brief.profile.backend === 'opencode') {
    const base = resolveExecutable('opencode') ?? process.env.OPENCODE_BIN ?? null;
    const args = ['run', '--model', brief.model];
    // opencode's name for an effort level is a model `variant` ("provider-specific reasoning
    // effort"), so the same per-stage setting rides that flag there.
    if (brief.effort) args.push('--variant', brief.effort);
    return { cmd: base ?? 'opencode', args };
  }
  const args = ['-p'];
  if (brief.profile.claudeProfile) args.push('--profile', brief.profile.claudeProfile);
  args.push('--model', brief.model);
  if (brief.effort) args.push('--effort', brief.effort);
  // --max-turns is the second ceiling on the same run, and it has to leave the same headroom as
  // the subprocess timeout (see DEFAULT_WORKER_TIMEOUT_MS in harness.ts): a task worker spends
  // turns reading the tracker, the code and its checks long before it writes anything, so 40 cut
  // real work off mid-flight just as the 3-minute wall did.
  args.push('--dangerously-skip-permissions', '--output-format', 'text', '--max-turns', '200');
  return { cmd: 'claude', args };
}

/** Parse the tee'd step log for the worker's final step page + the task it started. */
export function readStepLog(stepLog: string): { stepOut: string; workedTaskId?: string } {
  if (!existsSync(stepLog)) return { stepOut: '' };
  const raw = readFileSync(stepLog, 'utf8');
  const blocks = raw.split('--end--\n').filter(Boolean);

  let stepOut = '';
  let workedTaskId: string | undefined;
  for (const block of blocks) {
    let body = block;
    const reqMatch = /^# req\s+([A-Za-z0-9+/=]+)$/m.exec(body);
    let page: string | undefined;
    let task: string | undefined;
    if (reqMatch) {
      try {
        const req = JSON.parse(Buffer.from(reqMatch[1], 'base64').toString('utf8')) as {
          page?: string;
          task?: string;
        };
        page = req.page;
        task = req.task;
      } catch {
        /* not a JSON payload */
      }
      body = body.replace(reqMatch[0], '').trimStart();
    }
    if (page === 'start' && task) workedTaskId = task;
    const trimmed = body.trim();
    if (trimmed) stepOut = trimmed;
  }
  return { stepOut, workedTaskId };
}

function cleanup(dir: string): void {
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch {
    /* best-effort */
  }
}
