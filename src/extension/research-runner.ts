/**
 * RESEARCH RUNS — a question a task worker hands off, answered beside it (`research` page,
 * `TaskRecord.research`).
 *
 * The run sees ONLY what the parent handed over: its question, its context, the skills it named,
 * and the short read-only rule block below. No standing rules, user rules, skill list, tracker
 * protocol or CLAUDE.md — that is the point of it: a narrow question costs a narrow context. So
 * the spec carries no `cwd` (the claude backend adds CLAUDE.md to the system prompt whenever one is
 * set) and the CLI's own CLAUDE.md loading is switched off by env.
 *
 * It reads, never writes: Read/Grep/Glob and a short list of read-only shell commands; edits,
 * subagents and the tracker are denied. Its answer is its stdout; the host writes it back.
 *
 * Lifecycle: capped by `limit` concurrent runs (the rest queue in order), killed past `timeoutMs`
 * (reported timed-out), killed silently when the parent's run ends (`stopParent`) — the tracker
 * already marks those records abandoned.
 */
import { type ChildProcess, spawn } from '../shared/low-priority.ts';
import { treeFootprint } from '../tracker/footprint.ts';
import { readOnlyBreach } from '../tracker/held-readonly.ts';
import type { Profile } from '../shared/protocol.ts';
import type { ResearchRecord } from '../tracker/db/schema.ts';
import { SEED } from '../tracker/recipes/seed.ts';
import { runCommand } from './backends/index.ts';
import type { SpawnCommand } from './backends/types.ts';

export const RESEARCH_LIMIT = 3;
export const RESEARCH_TIMEOUT_MS = 15 * 60_000;
export const RESEARCH_MAX_TURNS = 60;

const READ_BASH = ['ls', 'cat', 'head', 'tail', 'wc', 'find', 'grep', 'rg', 'sed -n',
  ...[SEED.vcs.name, ...(process.env.GUIDE_VCS_TOOLS ?? '').split(',').map(s => s.trim()).filter(Boolean)]
    .flatMap(vcs => SEED.vcs.reads.map(sub => `${vcs} ${sub}`)),
];
export const RESEARCH_ALLOWED = ['Read', 'Grep', 'Glob', ...READ_BASH.map(c => `Bash(${c}:*)`)];
export const RESEARCH_DENIED = ['Edit', 'Write', 'NotebookEdit', 'Agent', 'Task', 'WebFetch', 'WebSearch'];

export const RESEARCH_SYSTEM = [
  'You answer ONE research question for another agent. Read-only.',
  'Read files, search code, run read-only commands. Never edit, write, commit or start other agents.',
  'Answer from what you saw: name files and lines. Cannot find out? Say so and why.',
  'Final message = the answer, plain markdown, nothing else.',
].join('\n');

export function researchPrompt(r: ResearchRecord): string {
  const parts = [`QUESTION:\n${r.question}`];
  if (r.context) parts.push(`CONTEXT:\n${r.context}`);
  if (r.skills.length) parts.push(`SKILLS to load first (Skill tool or their SKILL.md): ${r.skills.join(', ')}`);
  return parts.join('\n\n');
}

export function researchCommand(profile: Profile, model: string): SpawnCommand {
  const c = runCommand({
    profile,
    model,
    tools: ['Read', 'Grep', 'Glob', 'Bash'],
    allowed: RESEARCH_ALLOWED,
    denied: RESEARCH_DENIED,
    maxTurns: RESEARCH_MAX_TURNS,
    slashCommands: false,
    system: RESEARCH_SYSTEM,
  });
  return { ...c, env: { ...c.env, CLAUDE_CODE_DISABLE_CLAUDE_MDS: '1' } };
}

export type ResearchOutcome = { answer: string } | { failed: string; timedOut?: boolean };

interface Job {
  taskId: string;
  record: ResearchRecord;
}

export interface ResearchRunsOpts {
  cwd: string;
  /** What to spawn; `cwd` overrides the default one, so one cap can cover every folder. */
  command: (job: Job) => SpawnCommand & { cwd?: string; readOnlyRoot?: string };
  report: (taskId: string, id: string, outcome: ResearchOutcome) => void;
  limit?: number;
  timeoutMs?: number;
}

export class ResearchRuns {
  private readonly live = new Map<string, { job: Job; child: ChildProcess; stopped: boolean }>();
  private readonly waiting: Job[] = [];
  /** Every key ever started, so a record seen again on the next board change is not re-run. */
  private readonly seen = new Set<string>();

  constructor(private readonly opts: ResearchRunsOpts) {}

  running(): number {
    return this.live.size;
  }

  queued(): number {
    return this.waiting.length;
  }

  start(taskId: string, record: ResearchRecord): void {
    const key = `${taskId}/${record.id}`;
    if (this.seen.has(key)) return;
    this.seen.add(key);
    this.waiting.push({ taskId, record });
    this.drain();
  }

  stopParent(taskId: string): void {
    for (let i = this.waiting.length - 1; i >= 0; i--) if (this.waiting[i].taskId === taskId) this.waiting.splice(i, 1);
    for (const run of this.live.values()) {
      if (run.job.taskId !== taskId) continue;
      run.stopped = true;
      kill(run.child);
    }
  }

  private drain(): void {
    while (this.live.size < (this.opts.limit ?? RESEARCH_LIMIT) && this.waiting.length) this.launch(this.waiting.shift()!);
  }

  private launch(job: Job): void {
    const key = `${job.taskId}/${job.record.id}`;
    const { cmd, args, env, cwd = this.opts.cwd, readOnlyRoot } = this.opts.command(job);
    // Read-only is proven, not trusted: a tree that moved during the run fails it (held-readonly.ts).
    const before = readOnlyRoot ? treeFootprint(readOnlyRoot) : null;
    let child: ChildProcess;
    try {
      child = spawn(cmd, args, { cwd, env: { ...process.env, ...env }, stdio: ['pipe', 'pipe', 'pipe'], detached: true });
    } catch (err) {
      this.opts.report(job.taskId, job.record.id, { failed: err instanceof Error ? err.message : String(err) });
      this.drain();
      return;
    }
    const run = { job, child, stopped: false };
    this.live.set(key, run);
    let out = '';
    let errOut = '';
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      kill(child);
    }, this.opts.timeoutMs ?? RESEARCH_TIMEOUT_MS);
    child.stdout?.on('data', (d: Buffer) => (out = (out + d.toString()).slice(-60_000)));
    child.stderr?.on('data', (d: Buffer) => (errOut = (errOut + d.toString()).slice(-8_000)));
    let settled = false;
    const finish = (code: number | null, err?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      this.live.delete(key);
      if (!run.stopped) {
        const minutes = Math.round((this.opts.timeoutMs ?? RESEARCH_TIMEOUT_MS) / 60_000);
        const outcome: ResearchOutcome = timedOut
          ? { failed: `no answer within ${minutes || '<1'} min; the run was killed`, timedOut: true }
          : err
            ? { failed: err.message }
            : code === 0 && out.trim()
              ? { answer: out.trim() }
              : { failed: errOut.trim() || out.trim() || `the run exited ${code} and said nothing` };
        const breach = readOnlyRoot ? readOnlyBreach(before, treeFootprint(readOnlyRoot)) : undefined;
        this.opts.report(job.taskId, job.record.id, breach ? { failed: `research must only read: ${breach}` } : outcome);
      }
      this.drain();
    };
    child.on('error', err => finish(null, err));
    child.on('close', code => finish(code));
    child.stdin?.on('error', () => {});
    child.stdin?.end(researchPrompt(job.record) + '\n');
  }
}

/** The whole group: a CLI's own children (a Bash tool call) must not outlive it. */
function kill(child: ChildProcess): void {
  try {
    if (child.pid) process.kill(-child.pid, 'SIGKILL');
  } catch {
    child.kill('SIGKILL');
  }
}
