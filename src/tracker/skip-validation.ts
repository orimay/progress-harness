import { spawnSync } from '../shared/low-priority.ts';
import { SEED, type Vcs } from './recipes/seed.ts';
import { isNoOpCheck, parseBranches } from './gate.ts';

/**
 * WHAT A RECORDED CHECK PROVES.
 *
 * A worker never marks a criterion passed: its completion always goes to a validator (USER note
 * dxed0aff). This module only says, per criterion, whether a command that can fail actually ran
 * for it in this `complete` (`acProof`), so the receipt marks judgement as judgement. The rule
 * that used to skip the validator on such checks is gone.
 */

/**
 * THE WEAK-CHECK RULE: A CHECK THAT ONLY READS TEXT PROVES ALMOST NOTHING.
 *
 * `grep -c foo src/a.ts` can fail, so the no-op gate lets it through — but all it shows is that a
 * string exists, not that the code behaves. 13 completions skipped the validator on checks of
 * that shape (msg 6iav0l36nwcfkw26nzki), back when a worker's checks could skip it. So a check whose every branch is an inspection tool —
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
/** VCS reads (`<vcs> diff`, `<vcs> log`) — they show text, they run nothing. */
const VCS = new Set([SEED.vcs.name]);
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

/** A command's non-empty branches, each as one comparable string — quoting and spacing ignored. */
function branchKeys(cmd: string): string[] {
  return parseBranches(cmd)
    .filter(b => b.length > 0)
    .map(b => b.join(' '));
}

/**
 * Why criterion `checked` is NOT proven by the check that ran, or undefined when it is.
 *
 * Proven means every branch of it is a branch of `ran` — the command the tracker executed in this
 * `complete` — and it is a command that can fail and runs the work. Anything else (a file read, a
 * screen looked at, a test runner named but not run, a subtask's word) is judgement: true or not,
 * no machine stood behind it. The board shows it as such, and a validator reads it.
 *
 * `readsProve`: the VALIDATOR's own verdict. A read that can fail (`grep -q`, `test a -nt b`,
 * `cmp`) and ran in its check is proof there: the weak-check rule guards against a builder grading
 * text it wrote, and the validator did not write it. Without this, a criterion that is a fact on
 * disk (a log line, a file free of X, a bundle newer than its source) had no proof but the user's
 * eye, and the validator asked a user who never saw the task (msg yd4roqgm).
 */
export function acProof(checked: string | undefined, ran: string, readsProve = false): string | undefined {
  if (checked === undefined || isNoOpCheck(checked)) return 'rests on judgement, not on command that can fail';
  if (!readsProve && isWeakCheck(checked)) return 'checked by command that only reads text, not one that runs the work';
  const ranBranches = new Set(branchKeys(ran));
  if (!branchKeys(checked).every(b => ranBranches.has(b)))
    return 'is not a command that ran in this check';
  return undefined;
}

/** `cmd` cut at each `&&` outside quotes, every piece trimmed and non-empty. */
function andParts(cmd: string): string[] {
  const parts: string[] = [];
  let quote: string | undefined;
  let start = 0;
  for (let i = 0; i < cmd.length; i++) {
    const ch = cmd[i];
    if (quote !== undefined) {
      if (ch === quote) quote = undefined;
    } else if (ch === '\\') i++;
    else if (ch === '"' || ch === "'") quote = ch;
    else if (ch === '&' && cmd[i + 1] === '&') {
      parts.push(cmd.slice(start, i));
      start = i + 2;
      i++;
    }
  }
  parts.push(cmd.slice(start));
  return parts.map(p => p.trim()).filter(p => p.length > 0);
}

/**
 * A `checked` piece written as a sentence, not a command: a bare `and`, or a closing `in <dir>`.
 * Audit 6guqongt, 2026-10-22: '... InputTime and storydeck InputTime.stories.ts in app/web' was
 * spliced into the suggested check, which then failed.
 */
function isProse(part: string): boolean {
  const bare = part.replace(/'[^']*'|"[^"]*"/g, "''");
  return /\sand\s/.test(bare) || /\sin\s+\S+$/.test(bare);
}

/**
 * The `check` that would prove every `checked`: `ran`, then each `&&` piece of them not already a
 * branch of it, once, chained with `&&`. Task upxvxm12: validators told only "is not a command
 * that ran" retried up to 4 times; this is the line they can copy.
 */
export function correctedCheck(checked: string[], ran: string): string {
  const have = new Set(branchKeys(ran));
  const parts = ran.trim() === '' ? [] : [ran.trim()];
  for (const part of checked.flatMap(andParts)) {
    if (isProse(part)) continue;
    const keys = branchKeys(part);
    if (keys.length === 0 || keys.every(k => have.has(k))) continue;
    keys.forEach(k => have.add(k));
    parts.push(part);
  }
  return parts.join(' && ');
}

/**
 * WHICH READS COUNT AS PROOF (task 3s1sfe52nl5n77chfino). A criterion's own proof is a run; a read
 * stands only under a named exception: 2 = an on-disk fact the work did not write, 4 = the red step
 * of test-first read from the fix commit's parent, 5 = a removal read negated. Exception 1 (no
 * command can exist) goes to a judgement and the user; 3 (a file the worker wrote) is never proof;
 * 6 (done subtasks) the tracker sees itself.
 */
export const READ_EXCEPTIONS = new Set([2, 4, 5]);

/** Wording that claims a quality and names nothing that would show it. */
const VAGUE =
  /\b(works?|working|properly|correctly|as expected|better|cleaner|nicer|improved?|robust|looks? (good|right|fine)|user[- ]friendly|intuitive|seamless(ly)?)\b/i;
const PROOF_KIND =
  /\b(tests?|specs?|runs?|build|exits?|output|prints?|shows?|returns?|measur\w*|counts?|logs?|files?|lines?|commands?|reads?|confirms?|screen|page|board|refus\w*|errors?|pass(es)?|fails?|renders?|displays?|says?|lists?|names?)\b/i;

/** 1-based indexes of criteria worded as a quality with no proof kind named. */
export function unprovableAcs(acs: string[]): number[] {
  return acs.flatMap((a, i) => (VAGUE.test(a) && !PROOF_KIND.test(a) ? [i + 1] : []));
}

/** Files under `root` the work wrote: uncommitted changes plus commits since `sinceMs`, by the VCS recipe. Not a repo → none. */
export function workerWrittenFiles(root: string, sinceMs: number | undefined, vcs: Vcs = SEED.vcs): Set<string> {
  const out = new Set<string>();
  const lines = ([cmd, ...args]: string[]): string[] => {
    if (!cmd) return [];
    const r = spawnSync(cmd, args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], env: { ...process.env, ...vcs.env } });
    return r.error || r.status !== 0 ? [] : r.stdout.split('\n');
  };
  for (const line of lines(vcs.dirtyFiles))
    if (line.length > 3) out.add(line.slice(3).split(' -> ').pop()!.trim());
  if (sinceMs !== undefined) {
    const since = String(Math.floor(sinceMs / 1000));
    for (const line of lines(vcs.changedSince.map(a => a.replaceAll('{since}', since))))
      if (line.trim()) out.add(line.trim());
  }
  return out;
}

/** Fix commits an exception-4 read names: `<vcs> show <rev>^:<path>`. */
export function fixCommitsIn(checked: string, vcs: Vcs = SEED.vcs): string[] {
  const out: string[] = [];
  for (const branch of parseBranches(checked)) {
    const words = branch.filter(w => w !== '!');
    if (words[0] !== vcs.name || words[1] !== 'show') continue;
    for (const w of words.slice(2)) {
      const m = /^([^\s:^~-][^\s:^~]*)[\^~]/.exec(w);
      if (m) out.push(m[1]!);
    }
  }
  return [...new Set(out)];
}

/**
 * Why a fix commit cannot be the task's own: older than the task (`sinceMs`), or not resolvable.
 * Commit time is whole seconds, so compare in seconds; undefined = fine, or recipe has no read.
 */
export function fixPredates(root: string, rev: string, sinceMs: number, vcs: Vcs = SEED.vcs): string | undefined {
  const [cmd, ...args] = (vcs.commitTime ?? []).map(a => a.replaceAll('{rev}', rev));
  if (!cmd) return undefined;
  const r = spawnSync(cmd, args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], env: { ...process.env, ...vcs.env } });
  const sec = Number(String(r.stdout ?? '').trim().split('\n').pop());
  if (r.error || r.status !== 0 || !Number.isFinite(sec) || sec <= 0) return `fix commit ${rev} is not a commit in this project`;
  const started = Math.floor(sinceMs / 1000);
  if (sec < started)
    return `fix commit ${rev} (${new Date(sec * 1000).toISOString()}) is older than this task (${new Date(started * 1000).toISOString()}) — it is not this task's change`;
  return undefined;
}

/** The first file in `written` that `checked` names as an argument, if any. */
export function readsWrittenFile(checked: string, written: Set<string>): string | undefined {
  for (const branch of parseBranches(checked))
    for (const t of branch.slice(1)) {
      const p = t.replace(/^\.\//, '');
      if (written.has(p)) return p;
    }
  return undefined;
}

/** Paths `cmd` writes: redirect targets (`>`, `>>`, `&>`) and `tee` operands. */
function writtenBy(cmd: string): Set<string> {
  const out = new Set<string>();
  const strip = (p: string): string => p.replace(/^['"]|['"]$/g, '').replace(/^\.\//, '');
  for (const m of cmd.matchAll(/(?:^|[^<>&\d])\d*&?>>?\s*([^\s;&|<>()]+)/g)) out.add(strip(m[1]!));
  for (const m of cmd.matchAll(/\btee\s+((?:-\S+\s+)*)([^\s;&|<>()]+)/g)) out.add(strip(m[2]!));
  return out;
}

/**
 * Audit issue 4 (task 94jit58d): a validator approved a 201-check pass on `grep -q` of a run log the
 * WORKER left in a temp dir. Such a log is outside version control, so `workerWrittenFiles` never
 * sees it. A validator's read of a file outside the project (a temp-dir run log) is its proof only when its own check wrote that file first: the
 * re-run. Returns the path read that this check did not write, or undefined.
 */
export function readsForeignLog(checked: string, check: string, root: string): string | undefined {
  const own = writtenBy(check);
  for (const branch of parseBranches(checked)) {
    const words = branch.filter(w => w !== '!');
    const cmd = words[0]?.split('/').pop();
    if (cmd === undefined || cmd === 'cd' || !INSPECTION.has(cmd)) continue;
    for (const t of words.slice(1)) {
      if (t.startsWith('-') || !/[/.]/.test(t)) continue;
      const p = t.replace(/^\.\//, '');
      if (own.has(p)) continue;
      const outside = p.startsWith('/') && !p.startsWith(root.replace(/\/?$/, '/'));
      if (outside) return p;
    }
  }
  return undefined;
}
