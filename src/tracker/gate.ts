import type { SpawnSyncOptionsWithStringEncoding, SpawnSyncReturns } from 'node:child_process';
import { spawnSync } from 'node:child_process';

/**
 * Completion gate — the model-proof guardrail (spec direction 2026-07-08, msg g26av6u0:
 * "strong guard rails that will prevent this loose behaviour, regardless of how dumb the agent
 * model is"). A task tracker cannot read the agent's mind, but it CAN run a command and observe
 * its exit code. So `complete` no longer trusts prose — it demands a `check` command, RUNS it,
 * and only marks the task done if it exits 0. The command + its real output become the evidence.
 *
 * This closes the hole that let ~18 tasks be "completed" on 2026-07-07 with dx_notes that were
 * plans ("runComplete() SHOULD add a query…"), never code. A plan cannot make a check pass.
 */

/**
 * The no-op rule: REFUSE A CHECK THAT REFERENCES NOTHING.
 *
 * A check earns its place by consulting state the work changed — a file, a test name, a command
 * whose exit code can differ tomorrow. So the command is parsed into its branches (`;`, `&&`,
 * `||`, `|`, `&`, newline, subshell) and flagged when EVERY branch is trivial. One branch that
 * does real work is enough, which is what makes `echo running check; bun test x` legitimate.
 *
 * This replaced a single-token regex anchored `^…$`, which three shapes walked straight past
 * (measured 2026-08-30, each exiting 0 and stamped in as evidence): a command that is only a
 * shell comment (`# all tests pass` — a `#` prefix makes ANY sentence exit 0), a trivial leading
 * token with arguments appended (`: all step.test.ts tests pass`, `true # ran the whole suite`),
 * and a composite of trivial branches (`true; true`). Extending the alternation with more single
 * tokens would only have lost to the next suffix. The same regex ALSO rejected honest work:
 * `echo(\s.*)?` swallowed the rest of the line, so `echo running check; bun test x` was a no-op.
 */

/** Commands whose exit code cannot depend on anything the work did — trivial with ANY arguments,
 *  which is the point: the arguments are where the excuse gets written. */
const ALWAYS_TRIVIAL = new Set([
  ':',
  'cd',
  'date',
  'echo',
  'exit',
  'printf',
  'pwd',
  'sleep',
  'true',
]);
/** Prefixes that only choose HOW the next word runs; the real command is behind them. */
const COMMAND_PREFIXES = new Set(['builtin', 'command', 'env']);
/** Wrappers that take a whole command as an ARGUMENT — `bash -c "# done"` is still just a
 *  comment, so the argument is judged by the same rule rather than taken on trust. */
const SHELLS = new Set(['bash', 'dash', 'sh', 'zsh']);
/** `FOO=bar cmd` / `out=$(…)` — an assignment names no command, so it is skipped, not judged. */
const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;

/**
 * Split a shell command into branches of tokens, honouring quotes: comments are dropped, `>`/`<`
 * redirections and their targets are dropped (a target is not an operand), and separators end a
 * branch. Deliberately a rough parse — it decides whether a string is worth RUNNING, and any
 * mis-split lands on "non-trivial", i.e. it lets a check through rather than refusing honest work.
 */
function parseBranches(cmd: string): string[][] {
  const branches: string[][] = [];
  let tokens: string[] = [];
  let cur = '';
  let quote: string | undefined;
  /** `''` is an empty token, not the absence of one — tracked so it is not swallowed. */
  let quoted = false;
  let dropNextToken = false;
  const endToken = () => {
    if (cur === '' && !quoted) return;
    if (dropNextToken) dropNextToken = false;
    else tokens.push(cur);
    cur = '';
    quoted = false;
  };
  const endBranch = () => {
    endToken();
    branches.push(tokens);
    tokens = [];
  };
  for (let i = 0; i < cmd.length; i++) {
    const ch = cmd[i];
    if (quote !== undefined) {
      if (ch === quote) quote = undefined;
      else cur += ch;
      continue;
    }
    if (ch === '\\') {
      cur += ch + (cmd[i + 1] ?? '');
      i++;
      continue;
    }
    // Quotes are dropped from the token itself: `'true'` runs `true`, and a command word that
    // only LOOKS different because it is quoted must not read as a different command.
    if (ch === '"' || ch === "'") {
      quote = ch;
      quoted = true;
      continue;
    }
    // `#` opens a comment only at the START of a word — `foo#bar` is one token.
    if (ch === '#' && cur === '') {
      while (i < cmd.length && cmd[i] !== '\n') i++;
      i--;
      continue;
    }
    if (ch === '>' || ch === '<') {
      // A leading fd (`2>`, `&>`) belongs to the redirection, not to the command.
      if (/^\d*$|^&$/.test(cur)) cur = '';
      endToken();
      while (i + 1 < cmd.length && '><&'.includes(cmd[i + 1])) i++;
      dropNextToken = true;
      continue;
    }
    if (ch === ';' || ch === '\n' || ch === '|' || ch === '&' || ch === '(' || ch === ')') {
      endBranch();
      // `&&` / `||` are one separator, not two.
      if ((ch === '|' || ch === '&') && cmd[i + 1] === ch) i++;
      continue;
    }
    if ((ch === '{' || ch === '}') && cur === '') {
      endBranch();
      continue;
    }
    if (/\s/.test(ch)) {
      endToken();
      continue;
    }
    cur += ch;
  }
  endBranch();
  return branches;
}

/** True when this branch cannot fail for any reason connected to the work. */
function isTrivialBranch(branch: string[]): boolean {
  let tokens = branch;
  while (tokens.length > 0 && ASSIGNMENT.test(tokens[0])) tokens = tokens.slice(1);
  while (tokens.length > 1 && COMMAND_PREFIXES.has(tokens[0])) tokens = tokens.slice(1);
  const cmd = tokens[0];
  if (cmd === undefined) return true;
  const args = tokens.slice(1);
  if (ALWAYS_TRIVIAL.has(cmd)) return true;
  // `eval <cmd>` / `bash -c <script>`: the real check is the argument, judged by this same rule.
  if (cmd === 'eval') return isNoOpCheck(args.join(' '));
  if (SHELLS.has(cmd)) {
    const script = args[args.indexOf('-c') + 1];
    if (args.includes('-c') && script !== undefined) return isNoOpCheck(script);
  }
  // `test 1 = 1` proves nothing; `test -f x` / `test $(…) = 3` read state.
  if (cmd === 'test' || cmd === '[')
    return !args.some(a => a.startsWith('-') || a.includes('$') || a.includes('`'));
  // Operand-less `ls` succeeds in any directory; `ls src/gate.ts` does not.
  if (cmd === 'ls') return args.every(a => a.startsWith('-') || a === '.' || a === './');
  // `cat` reading nothing (or /dev/null) is the empty check spelled long.
  if (cmd === 'cat') return args.every(a => a.startsWith('-') || a === '/dev/null');
  return false;
}

export function isNoOpCheck(cmd: string): boolean {
  if (cmd.trim() === '') return true;
  return parseBranches(cmd).every(isTrivialBranch);
}

/**
 * The unreported-run rule: A TEST RUNNER THAT PRINTED NO SUMMARY DID NOT RUN.
 *
 * `runCheck` below spawns every check on a PIPE — `spawnSync` gives it no controlling terminal,
 * ever. `vp test` (vitest) wants a pty, and the documented failure here is that redirecting it
 * (`vpx vp test > log 2>&1`) EXITS 0 having printed no summary and run nothing; a `--reporter`
 * that fails to load has the same shape. Exit 0 with no summary is indistinguishable from a green
 * suite to an exit-code gate, which makes it the cheapest way to stamp a task done without doing
 * the work — the same unfailable green as the two `index.test.ts` cases that passed with a
 * completely dead child process (task fak6dh84yftz6xmg30ae).
 *
 * So a check whose LAST branch is a test runner has to show the run happened. Only the last
 * branch, because that is the branch whose exit code the check returns: `vp test x | grep -q pass`
 * or `out=$(bun test x); … | grep -q pass` already fail on an empty run by themselves, and must
 * not be second-guessed.
 */
/** Basenames that ARE the runner. */
const TEST_RUNNERS = new Set(['vitest']);
/** Basenames that are a runner only in front of `test` — `vp test`, `bun test`, `vpx bun test`. */
const TEST_SUBCOMMAND_RUNNERS = new Set(['bun', 'vp']);
/** What every one of those prints when it really ran (or really found nothing to run). */
const TEST_RUN_REPORTED =
  /\bTest Files\b|\bRan \d+ tests?\b|\bNo test files? found\b|^\s*\d+ (?:pass|fail)\b/m;

function endsInTestRunner(cmd: string): boolean {
  const branches = parseBranches(cmd).filter(b => b.length > 0);
  const last = branches.at(-1);
  if (last === undefined) return false;
  const words = last.map(t => t.split('/').pop() ?? t);
  return words.some(
    (w, i) => TEST_RUNNERS.has(w) || (TEST_SUBCOMMAND_RUNNERS.has(w) && words[i + 1] === 'test'),
  );
}

/** The refusal text when a runner reported nothing, or `undefined` when the run is believable. */
export function unreportedTestRun(cmd: string, output: string): string | undefined {
  if (!endsInTestRunner(cmd)) return undefined;
  if (TEST_RUN_REPORTED.test(output)) return undefined;
  return (
    'the check ran a test runner, exited 0, and printed NO run summary — that is the shape of a ' +
    'run that never happened, not of a passing suite. Checks run on a pipe, never a tty, and ' +
    '`vp test` needs a pty: redirected, it can exit 0 having run nothing. Re-run it through the ' +
    'pty wrapper — `scripts/vp-test <args>`, from the project root — or ' +
    '`script -q "$(mktemp -t vptest)" vpx vp test <args> < /dev/null`, and let the summary reach ' +
    "this check's output."
  );
}

export interface CheckResult {
  ok: boolean;
  exitCode: number;
  /** Combined stdout+stderr, trimmed. */
  output: string;
  timedOut: boolean;
  /** Set when the command exited 0 but its test runner never reported a run — see above. */
  unreported?: string;
}

/** How long a `check` may run when the caller declares no budget of its own. A timeout stays a
 * REFUSAL (see `runCheck`), so this default has to be wide enough for the honest whole-suite check
 * of the package the gate itself lives in — otherwise the cheapest way past the gate is to narrow
 * the check with `-t <filter>` until it fits, i.e. the gate teaches a worker to verify LESS than it
 * ran. Derived from measurement, not taste: the old 120_000 killed exactly that check, because the
 * bun-based fork this tree came from took 261.7s for its whole suite (2026-09-05, 888 tests / 25
 * files) and ~156s for its largest file alone. 540_000 is twice the slowest run measured then,
 * rounded up to the minute, which leaves the 600_000 ceiling `complete` accepts as declarable
 * headroom above it.
 *
 * A budget is the WRONG lever for a suite that outgrows it, and raising the number is not the
 * answer (8mtljl5n0rwrb8h09h6n): that same fork went on to measure 733s (2026-09-20, 1336 tests /
 * 54 files), past even the 600_000 ceiling, so no live whole-suite check could be declared at any
 * budget — and a check able to hold a lane for a quarter of an hour is its own problem anyway. The
 * supported route for a whole-suite gate is to run the suite OFF the clock and have the check
 * judge the captured log in milliseconds:
 *   `vscode-ext/progress-harness/scripts/test-strict.sh --verdict-only <log> --full`
 * which refuses a log older than any source file and a log covering fewer files than the suite
 * has, so neither a stale log nor a quietly narrowed run can pass for the whole run.
 *
 * THIS package is not such a suite today: the whole vitest run measured 26.75s on 2026-09-22
 * (1748 tests / 127 files), so its honest whole-suite check fits the default budget many times
 * over. The headroom above stays anyway — the budget serves every project the tracker is run in,
 * not just this one. */
export const CHECK_TIMEOUT_MS = 540_000;

/** The child-process seam `runCheck` spawns through. It exists so a test can hand `runCheck` a
 * stand-in and observe the DEADLINE it passes down without spending that deadline's wall clock —
 * module-level mocking is NOT available in this package (see `AGENTS.md`, "Mocking convention"):
 * this suite runs under `bun test`, where `vi.spyOn(childProcess, 'spawnSync')` silently fails to
 * reach the live import binding above. Production always uses the default. */
export type CheckSpawn = (
  cmd: string,
  opts: SpawnSyncOptionsWithStringEncoding,
) => SpawnSyncReturns<string>;

/** Run `cmd` in a shell at `cwd`, capturing exit code + combined output. A non-zero exit means the
 * work is NOT verified and completion must be refused. A TIMEOUT is refused the same way — it is
 * reported as exit 124 with `timedOut` set, because a check that never finished measured nothing —
 * so the budget it runs against (`CHECK_TIMEOUT_MS` unless the caller states one) must admit this
 * repo's own suite; see that constant.
 *
 * `shell: true` is /bin/sh, deliberately — NOT the user's `$SHELL`. Checks routinely carry an
 * unquoted glob that matches nothing (`grep -rn --include=*.ts foo src`); sh passes such a pattern
 * through literally, while zsh (`nomatch` on by default) aborts the whole command line before the
 * command runs and the completion is refused for a reason unrelated to the work. Pinned by
 * step.test.ts "the shell the check runs in". */
export function runCheck(
  cmd: string,
  cwd: string,
  timeoutMs = CHECK_TIMEOUT_MS,
  spawn: CheckSpawn = spawnSync,
): CheckResult {
  const r = spawn(cmd, {
    shell: true,
    cwd,
    encoding: 'utf8',
    timeout: timeoutMs,
    maxBuffer: 8 * 1024 * 1024,
  });
  const output = `${r.stdout ?? ''}${r.stderr ?? ''}`.trim();
  const timedOut = r.error !== undefined && (r.error as NodeJS.ErrnoException).code === 'ETIMEDOUT';
  const exitCode = timedOut ? 124 : (r.status ?? 1);
  // The exit code stays what the process really returned — only `ok` is withdrawn, so the caller
  // reports "exited 0 but ran nothing" rather than inventing a failure the command never had.
  const unreported = exitCode === 0 ? unreportedTestRun(cmd, output) : undefined;
  return { ok: exitCode === 0 && unreported === undefined, exitCode, output, timedOut, unreported };
}

/** First `n` lines of check output, for stamping into dx_notes without bloating the record. */
export function clampOutput(output: string, n = 20): string {
  const lines = output.split('\n');
  if (lines.length <= n) return output;
  return `${lines.slice(0, n).join('\n')}\n… (${lines.length - n} more line(s))`;
}
