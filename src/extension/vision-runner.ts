/**
 * SPAWNING THE VISION SIDE-RUN — a worker's equipment, a judge's shape.
 *
 * It needs the `guide` shim (it writes the description with `guide attachment describe`, which is
 * the whole point of the run) and nothing else a worker has: no registry claim — it is not a lane
 * and must not appear on the board as one — no task state, no permission bypass beyond reading a
 * file it wrote out itself. It looks, it describes, it exits, and the lane that was waiting spawns
 * on its own model with the description now in the task.
 *
 * Separate from `judgeRunner` (`supervisor.ts`) because of that shim: a judge must NOT be able to
 * write to the tracker, and this run exists to write one field to it.
 */
import { type ChildProcess, spawn } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Profile } from '../shared/protocol.ts';
import { resolveExecutable } from './exec.ts';

/**
 * NO WALL CLOCK ON A RUN THAT IS WORKING — the same rule the worker command states
 * (`DEFAULT_WORKER_TIMEOUT_MS` is gone: "a worker is stopped because its task left the lane's
 * state, or because the judge ruled, never because a number ran out").
 *
 * What is left here is a SILENCE watch, not a duration cap: the timer is reset by every byte the
 * child writes, so a side-run that is reading a large image, retrying a rate limit or writing a
 * long transcription is never cut off for taking its time. Only a child that has said nothing at
 * all for this long is killed, and the lane it holds is the reason there is a watch at all.
 */
export const VISION_QUIET_MS = 300_000;

/** The other ceiling, the one a worker keeps too: turns, not seconds. It opens N files and writes N
 *  descriptions, so this is generous by a wide margin and only catches a loop. */
export const VISION_MAX_TURNS = '40';

/** Everything this child may do: read the file it wrote out, and talk to the tracker about
 *  attachments. No edits, no other tracker page — claude honours this list, opencode has no
 *  per-invocation equivalent and is held by the prompt alone. */
export const VISION_TOOLS = [
  'Read',
  'Bash(guide attachment open:*)',
  'Bash(guide attachment describe:*)',
].join(',');

export interface VisionSpawn {
  profile: Profile;
  model: string;
  /** The tracker root the run happens in, and the DB it describes into. */
  projectRoot: string;
  /** Same two the worker shim needs (`agent-runtime.ts`): the bundled CLI and the node to run it. */
  guideCliBin: string;
  nodeBin: string;
  /** How long the child may say NOTHING before the look is abandoned. Never a cap on its length. */
  quietMs?: number;
}

/** The command line, split out so it can be asserted without spawning anything. */
export function visionCommand(
  profile: Profile,
  model: string,
): { cmd: string; args: string[]; env: Record<string, string> } {
  if (profile.backend === 'opencode') {
    const base = resolveExecutable('opencode') ?? process.env.OPENCODE_BIN ?? 'opencode';
    return { cmd: base, args: ['run', '--model', model], env: {} };
  }
  const args = [
    '-p',
    '--model',
    model,
    '--output-format',
    'text',
    '--allowedTools',
    VISION_TOOLS,
    '--max-turns',
    VISION_MAX_TURNS,
    // NOBODY IS THERE TO ANSWER A PERMISSION PROMPT — the same reason the judge denies them: a
    // prompt outside the allow-list would wait for an answer that cannot arrive, until the timeout.
    '--permission-prompts',
    'none',
  ];
  const configDir = profile.claudeConfigDir ?? '';
  const base = resolveExecutable('claude') ?? 'claude';
  return { cmd: base, args, env: configDir ? { CLAUDE_CONFIG_DIR: configDir } : {} };
}

/**
 * Run one side-run and resolve with everything it said. The output is kept because it is read for a
 * REFUSAL (`detectVisionRefusal`): a model that answers "I cannot see images" has just told the
 * harness a fact worth remembering, and that is the only moment it ever says so.
 */
export function visionRunner(opts: VisionSpawn): (prompt: string) => Promise<string> {
  const quietMs = opts.quietMs ?? VISION_QUIET_MS;
  return prompt =>
    new Promise<string>((resolve, reject) => {
      const dir = mkdtempSync(join(tmpdir(), 'ph-vision-'));
      const binDir = join(dir, 'bin');
      mkdirSync(binDir, { recursive: true });
      const shim = join(binDir, 'guide');
      writeFileSync(shim, ['#!/bin/sh', 'exec "$GUIDE_NODE_BIN" "$GUIDE_CLI_BIN" "$@"'].join('\n'));
      chmodSync(shim, 0o755);

      const { cmd, args, env: accountEnv } = visionCommand(opts.profile, opts.model);
      const env: NodeJS.ProcessEnv = {
        ...process.env,
        PATH: `${binDir}:${process.env.PATH ?? ''}`,
        GUIDE_CLI_BIN: opts.guideCliBin,
        GUIDE_NODE_BIN: opts.nodeBin,
        GUIDE_PROJECT_ROOT: opts.projectRoot,
        GUIDE_DB_DIR: opts.projectRoot,
      };
      // The profile decides the account, never an inherited variable — same rule as every spawn.
      delete env.CLAUDE_CONFIG_DIR;
      Object.assign(env, accountEnv);

      let child: ChildProcess;
      try {
        child = spawn(cmd, args, { cwd: opts.projectRoot, env, stdio: ['pipe', 'pipe', 'pipe'] });
      } catch (err) {
        reject(err instanceof Error ? err : new Error(String(err)));
        return;
      }
      let out = '';
      /** Reset by every byte from either pipe: the watch is on SILENCE, never on duration. */
      let quiet: ReturnType<typeof setTimeout>;
      const heard = () => {
        clearTimeout(quiet);
        quiet = setTimeout(giveUp, quietMs);
      };
      // STDERR IS READ, not merely piped: an unread pipe fills at 64KB and the child blocks on its
      // next write — a run that "timed out" while it was in fact stuck writing a warning.
      let errOut = '';
      let done = false;
      function giveUp(): void {
        if (done) return;
        done = true;
        try {
          child.kill('SIGTERM');
        } catch {
          /* already gone */
        }
        reject(new Error(`the side-run said nothing for ${Math.round(quietMs / 1000)}s`));
      }
      child.stdout?.on('data', (d: Buffer) => {
        heard();
        out += d.toString();
        if (out.length > 60_000) out = out.slice(-60_000);
      });
      child.stderr?.on('data', (d: Buffer) => {
        heard();
        errOut += d.toString();
        if (errOut.length > 8_000) errOut = errOut.slice(-8_000);
      });
      child.on('error', err => {
        if (done) return;
        done = true;
        clearTimeout(quiet);
        reject(err);
      });
      child.on('close', () => {
        if (done) return;
        done = true;
        clearTimeout(quiet);
        // A CLI that failed says so on stderr and writes nothing to stdout. The REFUSAL case is not
        // a failure though — "I cannot read images" is an answer, and it arrives on stdout.
        if (!out.trim()) {
          reject(new Error(errOut.trim() || 'the side-run said nothing'));
          return;
        }
        resolve(out);
      });
      heard();
      child.stdin?.end(prompt + '\n');
    });
}
