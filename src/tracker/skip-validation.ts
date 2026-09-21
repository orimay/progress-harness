import { spawnSync } from 'node:child_process';
import { isNoOpCheck } from './gate.ts';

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
 *   1. every acceptance criterion is answered by a RECORDED, non-trivial command, and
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

/** Run a command for its stdout, or null when it is not installed / fails. */
function ask(cmd: string, args: string[], cwd: string): null | string {
  const r = spawnSync(cmd, args, { cwd, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 });
  if (r.error || r.status !== 0) return null;
  return r.stdout;
}

/**
 * The files that have MOVED in this tree, as its own VCS sees them — jj first because this
 * monorepo is jj, git second (tracked edits plus untracked additions, since a brand-new test file
 * is exactly the case rule 2 is about), null when neither answers.
 *
 * It is the working copy, not a per-task diff: the tracker records no file ownership, and with the
 * lanes running in parallel the working copy is a SUPERSET of what this task touched. A superset
 * is the safe direction — it can only send a task to a validator that might have skipped it.
 */
export function changedFiles(root: string): null | string[] {
  const jj = ask('jj', ['diff', '--name-only'], root);
  if (jj !== null) return lines(jj);
  const tracked = ask('git', ['diff', '--name-only', 'HEAD'], root);
  if (tracked === null) return null;
  const untracked = ask('git', ['ls-files', '--others', '--exclude-standard'], root) ?? '';
  return [...lines(tracked), ...lines(untracked)];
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
 * criterion was answered by anything other than a command of this task's own.
 */
export function skipValidation(
  checks: (string | undefined)[],
  changed: null | string[],
): SkipDecision {
  if (checks.length === 0)
    return { skip: false, reason: 'no acceptance criteria to check mechanically' };
  const unchecked = checks.findIndex(c => c === undefined || isNoOpCheck(c));
  if (unchecked !== -1)
    return {
      skip: false,
      reason: `AC ${unchecked + 1} rests on judgement, not on a command that can fail`,
    };
  if (changed === null)
    return { skip: false, reason: 'no jj/git here, so it cannot be told whether tests moved' };
  const test = changed.find(isTestPath);
  if (test !== undefined)
    return { skip: false, reason: `this change touches ${test} — the checks themselves moved` };
  return {
    skip: true,
    reason: `all ${checks.length} criteria are answered by commands that would fail, and no test file moved`,
  };
}
