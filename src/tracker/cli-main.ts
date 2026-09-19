/**
 * Standalone entry for the vendored tracker, buildable as `dist/guide-cli.cjs`. This is what agent
 * subprocess workers (`claude -p` / `opencode run`) hit through their `guide` PATH shim: exactly
 * the same `cliMain()` the extension host runs in-process, joined to the same daemon.
 *
 * Env contract (mirrors `runtime.ts`):
 *   GUIDE_PROJECT_ROOT   project root the tracker data lives in (default: cwd)
 *   GUIDE_DB_DIR         same as above for the DB directory
 */
import { CLI, ExitSignal } from './cli-env.ts';
import { cliMain } from './index.ts';

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  CLI.argv = ['<host>', '<tracker>', ...argv];
  CLI.isTTY = false;
  // This is a REAL process, so `step -` must read the real pipe. It used to be wired to
  // `stdinFrom('')` — the test-only sink — which made every heredoc payload arrive EMPTY and
  // route to the default work page at exit 0, silently discarding the write the caller sent.
  CLI.stdin = process.stdin;
  if (!process.env.GUIDE_PROJECT_ROOT) {
    process.env.GUIDE_PROJECT_ROOT = process.cwd();
    process.env.GUIDE_DB_DIR = process.cwd();
  }
  try {
    await cliMain();
  } catch (caught) {
    if (caught instanceof ExitSignal) {
      process.exit(caught.code);
    }
    throw caught;
  }
  // cliMain exits via ExitSignal normally; if it returned, signal success explicitly.
  process.exit(0);
}

void main();
