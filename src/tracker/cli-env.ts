/**
 * The process-shape a vendored tracker command runs under. The upstream `index.ts` read
 * `process.argv`, `process.stdin` and `process.exit` directly; in the extension host those mean
 * the VSCode host process, so this module replaces them with an injectable surface that
 * `TrackerRuntime` (runtime.ts) sets for exactly the duration of one command.
 */

/**
 * Who issued the running command. Set by the PROCESS, never by a payload: the standalone CLI an
 * agent shells out to (cli-main.ts) never sets it, so it stays `agent`; only the extension host's
 * in-process runtime (runtime.ts `call`) names `host`, `supervisor` or `user`. USER RULING,
 * 2026-09-28: nobody may pretend to be the user, and the possibility must not exist.
 */
export type Caller = 'agent' | 'host' | 'supervisor' | 'user';

export interface CliEnv {
  /** The command line the vendored `main()` dispatches on: index 0 = subcommand name. */
  argv: string[];
  /** What `step -` reads its payload from. */
  stdin: AsyncIterable<Buffer | string> & { isTTY?: boolean };
  /** Whether stdin is attached to a terminal — only used to gate the interactive exit guard. */
  isTTY: boolean;
  caller: Caller;
}

/** The injected process-shape of the tracker bridge. Defaults mirror a shell invocation so the
 * vendored sources keep typechecking and behave like the CLI when nothing injects. */
export const CLI: CliEnv = {
  argv: [],
  stdin: Object.assign(Object.create(null), { isTTY: false }) as CliEnv['stdin'],
  isTTY: false,
  caller: 'agent',
};

/** A command finished: the vendored `process.exit(code)` became this, caught by the runtime. */
export class ExitSignal extends Error {
  readonly code: number;
  constructor(code: number) {
    super(`guide-cli exited with code ${code}`);
    this.name = 'ExitSignal';
    this.code = code;
  }
}

/** `step -` convenience sink written from a string, for tests. */
export function stdinFrom(text: string): CliEnv['stdin'] {
  return {
    isTTY: false,
    // oxfmt writes the star this way; @stylistic wants it glued to `async`. The formatter owns
    // the spelling — a lint rule cannot win an argument the formatter reverses on every save.
    // `async` because the iterator protocol this stands in for is async; there is nothing to
    // await in a one-chunk sink.
    // oxlint-disable-next-line @stylistic/generator-star-spacing, typescript/require-await
    async *[Symbol.asyncIterator](): AsyncIterator<Buffer | string> {
      yield Buffer.from(text, 'utf8');
    },
  };
}
