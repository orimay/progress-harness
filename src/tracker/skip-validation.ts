import { spawnSync } from '../shared/low-priority.ts';
import { isNoOpCheck, parseBranches } from './gate.ts';

/**
 * WHEN THERE IS NOTHING FOR A JUDGE TO JUDGE.
 *
 * The validate lane exists for the one thing a builder cannot do for itself: decide whether what
 * it wrote means what was asked. It does NOT exist to watch an exit code a second time — the
 * tracker already ran the check and already refused a non-zero (`gate.ts`). So a completion where
 * every criterion is answered by a machine check that the builder did not itself write has no
 * judgement left in it, and spawning an agent to re-read it costs a worker slot and a context for
 * nothing.
 *
 * THE RULE, decided without a single token:
 *   1. every acceptance criterion is answered by a RECORDED, non-trivial command that RUNS
 *      something — not one that only reads text (see `isWeakCheck`) — and that the tracker
 *      actually ran, as a branch of the task's `check`, and
 *   2. none of the files this change touched is a test file.
 *
 * Rule 2 is the whole safety of rule 1. A builder that wrote the test its own work is checked by
 * has performed exactly the self-assessment the second pair of eyes exists to catch, so a diff
 * touching tests always goes to a validator — the greener the suite it wrote, the more that is
 * true. A criterion "covered by subtask" is not a machine check either: it is a claim about
 * another row, which is judgement.
 *
 * NO VCS, NO SKIP. Without a file list there is no way to tell whether tests moved, and the
 * conservative answer to "I cannot tell" is the validator, not the shortcut.
 */
export interface SkipDecision {
  /** True only when nothing is left to judge — see the rule above. */
  skip: boolean;
  /** Why, in the words the receipt prints. Always set, for both answers. */
  reason: string;
}

/** Paths that make a change self-assessed: the checks themselves moved. */
const TEST_PATH =
  /(^|\/)(tests?|__tests__|spec|specs)\/|\.(test|spec)\.[cm]?[jt]sx?$|(^|\/)test_[^/]+\.py$|_test\.(go|py|rb)$|_spec\.rb$/i;

export function isTestPath(path: string): boolean {
  return TEST_PATH.test(path.trim());
}

/**
 * THE WEAK-CHECK RULE: A CHECK THAT ONLY READS TEXT PROVES ALMOST NOTHING.
 *
 * `grep -c foo src/a.ts` can fail, so the no-op gate lets it through — but all it shows is that a
 * string exists, not that the code behaves. 13 completions skipped the validator on checks of
 * that shape (msg 6iav0l36nwcfkw26nzki). So a check whose every branch is an inspection tool —
 * search, print, count, list, diff, a VCS read — answers its criterion with text the builder
 * itself wrote, which is judgement, and keeps the validator. One branch that runs anything else
 * (a test, a build, a script) is enough to count.
 */
const INSPECTION = new Set([
  ...['ag', 'awk', 'cat', 'cmp', 'cut', 'diff', 'egrep', 'fgrep', 'file', 'find', 'grep'],
  ...['head', 'jq', 'less', 'ls', 'more', 'nl', 'rg', 'sed', 'sort', 'stat', 'tail', 'tr'],
  ...['uniq', 'wc', 'xargs', 'test', '[', '[['],
  ...[':', 'cd', 'echo', 'printf', 'pwd', 'true', 'exit', 'date', 'sleep'],
]);
/** VCS reads: `git diff`, `jj log` — they show text, they run nothing. */
const VCS = new Set(['git', 'jj']);
const VCS_READS = new Set(['blame', 'diff', 'grep', 'log', 'ls-files', 'show', 'st', 'status']);
const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;
const PREFIXES = new Set(['builtin', 'command', 'env']);

export function isWeakCheck(cmd: string): boolean {
  return parseBranches(cmd).every(branch => {
    let tokens = branch;
    while (tokens.length > 0 && ASSIGNMENT.test(tokens[0])) tokens = tokens.slice(1);
    while (tokens.length > 1 && PREFIXES.has(tokens[0])) tokens = tokens.slice(1);
    const word = tokens[0]?.split('/').pop();
    if (word === undefined) return true;
    if (INSPECTION.has(word)) return true;
    if (VCS.has(word)) return VCS_READS.has(tokens.find((t, i) => i > 0 && !t.startsWith('-')) ?? '');
    return false;
  });
}

/** Run a command for its stdout, or null when it is not installed / fails. */
function ask(cmd: string, args: string[], cwd: string): null | string {
  const r = spawnSync(cmd, args, { cwd, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 });
  if (r.error || r.status !== 0) return null;
  return r.stdout;
}

/**
 * The files that have MOVED in this tree, as git sees them — tracked edits plus untracked
 * additions, since a brand-new test file is exactly the case rule 2 is about; null when git does
 * not answer.
 *
 * It is the working copy, not a per-task diff: the tracker records no file ownership, and with the
 * lanes running in parallel the working copy is a SUPERSET of what this task touched. A superset
 * is the safe direction — it can only send a task to a validator that might have skipped it.
 *
 * `since` adds every file of every commit made after it: a builder's `complete` is refused while
 * work is uncommitted (tracker/tree-gate.ts), so by then the working copy is clean and the task's
 * own test, if it wrote one, is in a commit. Commits by other lanes in that window widen the
 * superset, the same safe direction.
 */
export function changedFiles(root: string, since?: Date): null | string[] {
  const tracked = ask('git', ['diff', '--name-only', 'HEAD'], root);
  if (tracked === null) return null;
  const untracked = ask('git', ['ls-files', '--others', '--exclude-standard'], root) ?? '';
  const committed = since
    ? ask('git', ['log', `--since=${since.toISOString()}`, '--name-only', '--format='], root)
    : '';
  if (committed === null) return null;
  return [...new Set([...lines(tracked), ...lines(untracked), ...lines(committed)])];
}

/** A command's non-empty branches, each as one comparable string — quoting and spacing ignored. */
function branchKeys(cmd: string): string[] {
  return parseBranches(cmd)
    .filter(b => b.length > 0)
    .map(b => b.join(' '));
}

function lines(out: string): string[] {
  return out
    .split('\n')
    .map(l => l.trim())
    .filter(l => l !== '' && !l.startsWith('.guide/'));
}

/**
 * The decision itself — pure, so the rule can be read and tested without a repo.
 *
 * `checks` is one entry per criterion in order: the recorded command, or undefined where the
 * criterion was answered by anything other than a command of this task's own. `ran` is the
 * `check` the tracker actually executed: an AC's `checked` is only a STORED string, so it counts
 * as a machine check only when every branch of it is a branch of `ran`. Otherwise a builder could
 * name a test runner beside each criterion and send a weaker check.
 */
export function skipValidation(
  checks: (string | undefined)[],
  changed: null | string[],
  ran: string,
): SkipDecision {
  if (checks.length === 0)
    return { skip: false, reason: 'no acceptance criteria to check mechanically' };
  const unchecked = checks.findIndex(c => c === undefined || isNoOpCheck(c));
  if (unchecked !== -1)
    return {
      skip: false,
      reason: `AC ${unchecked + 1} rests on judgement, not on command that can fail`,
    };
  const weak = checks.findIndex(c => c !== undefined && isWeakCheck(c));
  if (weak !== -1)
    return {
      skip: false,
      reason: `AC ${weak + 1} is checked by a command that only reads text, not one that runs the work`,
    };
  const ranBranches = new Set(branchKeys(ran));
  const unrun = checks.findIndex(c => c !== undefined && !branchKeys(c).every(b => ranBranches.has(b)));
  if (unrun !== -1)
    return {
      skip: false,
      reason: `AC ${unrun + 1} names a command that is not part of the check that ran`,
    };
  if (changed === null)
    return { skip: false, reason: 'no git here, so it cannot be told whether tests moved' };
  const test = changed.find(isTestPath);
  if (test !== undefined)
    return { skip: false, reason: `this change touches ${test} — checks themselves moved` };
  return {
    skip: true,
    reason: `all ${checks.length} criteria are answered by commands that would fail, and no test file moved`,
  };
}
