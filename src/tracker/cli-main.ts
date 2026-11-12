/**
 * Standalone entry for the vendored tracker, buildable as `dist/guide-cli.cjs`. This is what agent
 * subprocess workers (`claude -p` / `opencode run`) hit through their `guide` PATH shim: exactly
 * the same `cliMain()` the extension host runs in-process, joined to the same daemon.
 *
 * Env contract (mirrors `runtime.ts`):
 *   GUIDE_PROJECT_ROOT   project root the tracker data lives in (default: cwd)
 *   GUIDE_DB_DIR         same as above for the DB directory
 *   GUIDE_EMBEDDER=zero  keep `embed.ts`'s inert zero vectors instead of loading the model — for a
 *                        spawning test that never reads a vector and must not pay the ONNX load
 */
import { CLI, ExitSignal } from './cli-env.ts';
import { embedderLoaded, registerModelEmbedder } from './embed-model.ts';
import { EMBEDDING_DIM, setEmbedder } from './embed.ts';
import { cliMain } from './index.ts';

/**
 * End the process with `code`.
 *
 * `process.exit()` while the ONNX embedding runtime is loaded ABORTS instead of exiting —
 * `libc++abi: ... mutex lock failed`, status 134 — after the page has already been printed
 * (measured 2026-09-21 on a live `search`). A caller reading the exit code sees a crash for a
 * command that fully succeeded. Falling off the end of `main` tears the same runtime down
 * cleanly, so a run that loaded the model just sets the code and lets the loop drain. The
 * watchdog is unref'd and only fires if something else holds the loop open: better to end in the
 * old bad way than to hang a worker forever on a process that already said everything it had to
 * say.
 */
function endRun(code: number): void {
  process.exitCode = code;
  if (!embedderLoaded()) process.exit(code);
  setTimeout(() => process.exit(code), 5_000).unref();
}

/**
 * A reader that closes the pipe early (`guide step ... | head -80`) makes every later stdout write
 * fail with EPIPE. Unhandled, that surfaces as a stack trace and exit 1 for a step whose work
 * already landed. Nobody is left to read the rest, so the output is dropped and the run ends with
 * its own code. Any other stdout error still throws.
 */
function ignoreClosedReader(): void {
  process.stdout.on('error', (error: NodeJS.ErrnoException) => {
    if (error.code !== 'EPIPE') throw error;
  });
}

async function main(): Promise<void> {
  ignoreClosedReader();
  const argv = process.argv.slice(2);
  CLI.argv = ['<host>', '<tracker>', ...argv];
  CLI.isTTY = false;
  // This is a REAL process, so `step -` must read the real pipe. It used to be wired to
  // `stdinFrom('')` — the test-only sink — which made every heredoc payload arrive EMPTY and
  // route to the default work page at exit 0, silently discarding the write the caller sent.
  CLI.stdin = process.stdin;
  // Real vectors for this process. Lazy inside — nothing is loaded until a page actually embeds —
  // so the pages that never touch a vector (nearly all of them) are unaffected.
  // `zero` asked for the inert vectors on purpose, so the "no embedder registered" warning is noise.
  if (process.env.GUIDE_EMBEDDER === 'zero')
    setEmbedder(texts => Promise.resolve(texts.map(() => new Array<number>(EMBEDDING_DIM).fill(0))));
  else registerModelEmbedder();
  if (!process.env.GUIDE_PROJECT_ROOT) {
    process.env.GUIDE_PROJECT_ROOT = process.cwd();
    process.env.GUIDE_DB_DIR = process.cwd();
  }
  try {
    await cliMain();
  } catch (caught) {
    if (caught instanceof ExitSignal) {
      endRun(caught.code);
      return;
    }
    throw caught;
  }
  // cliMain exits via ExitSignal normally; if it returned, signal success explicitly.
  endRun(0);
}

void main();
