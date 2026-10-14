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
 * Why criterion `checked` is NOT proven by the check that ran, or undefined when it is.
 *
 * Proven means every branch of it is a branch of `ran` — the command the tracker executed in this
 * `complete` — and it is a command that can fail and runs the work. Anything else (a file read, a
 * screen looked at, a test runner named but not run, a subtask's word) is judgement: true or not,
 * no machine stood behind it. The board shows it as such, and a validator reads it.
 */
export function acProof(checked: string | undefined, ran: string): string | undefined {
  if (checked === undefined || isNoOpCheck(checked)) return 'rests on judgement, not on command that can fail';
  if (isWeakCheck(checked)) return 'checked by command that only reads text, not one that runs the work';
  const ranBranches = new Set(branchKeys(ran));
  if (!branchKeys(checked).every(b => ranBranches.has(b)))
    return 'is not a command that ran in this check';
  return undefined;
}

/**
 * The decision itself — pure, so the rule can be read and tested without a repo.
 *
 * `checks` is one entry per criterion in order: the recorded command, or undefined where the
 * criterion was answered by anything other than a command of this task's own. `ran` is the
 * `check` the tracker actually executed: an AC's `checked` is only a STORED string, so it counts
 * as a machine check only when every branch of it is a branch of `ran` (`acProof`). Otherwise a
 * builder could name a test runner beside each criterion and send a weaker check.
 *
 * `unrun` names each floor the tracker could not run here (no git, no typecheck script). A floor
 * that is absent proves nothing, so it never counts as passed: the task goes to a validator, told
 * which floors it has to cover itself.
 */
export function skipValidation(
  checks: (string | undefined)[],
  changed: null | string[],
  ran: string,
  unrun: string[] = [],
): SkipDecision {
  if (checks.length === 0)
    return { skip: false, reason: 'no acceptance criteria to check mechanically' };
  for (const [i, c] of checks.entries()) {
    const why = acProof(c, ran);
    if (why) return { skip: false, reason: `AC ${i + 1} ${why}` };
  }
  // One suite named beside several criteria proves the suite passes, not that it tests each of
  // them (msg 1iiri14g). Each criterion needs a command branch no other criterion names.
  const keys = checks.map(c => branchKeys(c!));
  for (const [i, own] of keys.entries()) {
    const others = new Set(keys.filter((_, j) => j !== i).flat());
    if (own.every(b => others.has(b)))
      return { skip: false, reason: `AC ${i + 1} shares its check command with another criterion — no command of its own` };
  }
  if (changed === null)
    return { skip: false, reason: 'no git here, so it cannot be told whether tests moved' };
  if (unrun.length > 0) return { skip: false, reason: `not checked by machine here: ${unrun.join('; ')}` };
  const test = changed.find(isTestPath);
  if (test !== undefined)
    return { skip: false, reason: `this change touches ${test} — checks themselves moved` };
  return {
    skip: true,
    reason: `all ${checks.length} criteria are answered by commands that would fail, and no test file moved`,
  };
}
