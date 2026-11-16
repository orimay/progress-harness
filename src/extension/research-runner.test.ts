import { execFileSync } from 'node:child_process';
import { SEED } from '../tracker/recipes/seed.ts';
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { ResearchRecord } from '../tracker/db/schema.ts';
import type { Profile } from '../shared/protocol.ts';
import { researchCommand, researchPrompt, ResearchRuns, type ResearchOutcome } from './research-runner.ts';
import { slow } from '../test-scale.ts';

const CLAUDE: Profile = { name: 'claude:work', backend: 'claude', models: [] };

const record = (id: string, over: Partial<ResearchRecord> = {}): ResearchRecord => ({
  id,
  question: `what does ${id} do?`,
  context: `look at src/${id}.ts`,
  skills: [],
  state: 'running',
  read: false,
  created_at: new Date().toISOString(),
  ...over,
});

/** A fake CLI: a shell script whose body is the test's, reading the prompt on stdin. */
function fakeCli(body: string): { cmd: string; dir: string } {
  const dir = mkdtempSync(join(tmpdir(), 'research-test-'));
  const cmd = join(dir, 'cli');
  writeFileSync(cmd, `#!/bin/sh\n${body}\n`);
  chmodSync(cmd, 0o755);
  return { cmd, dir };
}

function harness(body: string, opts: { limit?: number; timeoutMs?: number } = {}) {
  const { cmd, dir } = fakeCli(body);
  const outcomes: { taskId: string; id: string; outcome: ResearchOutcome }[] = [];
  const runs = new ResearchRuns({
    cwd: dir,
    command: () => ({ cmd, args: [], env: { DIR: dir } }),
    report: (taskId, id, outcome) => void outcomes.push({ taskId, id, outcome }),
    ...opts,
  });
  return { runs, outcomes, dir };
}

const until = async (ok: () => boolean, ms = slow(5_000)) => {
  const end = Date.now() + slow(ms);
  while (!ok()) {
    if (Date.now() > end) throw new Error('condition never held');
    await new Promise(r => setTimeout(r, 20));
  }
};

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

describe('research run prompt and tools', () => {
  it('prompt holds the question, handed context and named skills, and no standing rules', () => {
    const p = researchPrompt(record('r1', { skills: ['code-review'] }));
    expect(p).toContain('what does r1 do?');
    expect(p).toContain('look at src/r1.ts');
    expect(p).toContain('code-review');
    expect(p).not.toMatch(/STANDING CONTEXT|USER RULES|SKILLS —|guide step|page/);
  });

  it('a record with no skills names none', () => {
    expect(researchPrompt(record('r2'))).not.toMatch(/skill/i);
  });

  it('claude command shows read tools only, denies writes, carries no CLAUDE.md or skills', () => {
    const { args, env } = researchCommand(CLAUDE, 'claude-sonnet-5-5');
    const tools = args[args.indexOf('--tools') + 1].split(',');
    expect(tools.sort()).toEqual(['Bash', 'Glob', 'Grep', 'Read']);
    const allowed = args[args.indexOf('--allowedTools') + 1];
    expect(allowed).not.toMatch(/Edit|Write|Agent|Bash,|Bash$/);
    expect(args[args.indexOf('--disallowedTools') + 1]).toMatch(/Edit/);
    expect(args).toContain('--disable-slash-commands');
    expect(args).not.toContain('--dangerously-skip-permissions');
    const system = args[args.indexOf('--append-system-prompt') + 1];
    expect(system).toMatch(/read-only/i);
    expect(system).not.toMatch(/Global rules|STANDING CONTEXT|guide/);
    expect(env.CLAUDE_CODE_DISABLE_CLAUDE_MDS).toBe('1');
  });
});

describe('research run lifecycle', () => {
  it('starts while the caller goes on, gets the prompt, reports its answer', async () => {
    const h = harness('cat > "$DIR/prompt"; echo "the answer"');
    h.runs.start('task:p', record('r1'));
    expect(h.runs.running()).toBe(1);
    await until(() => h.outcomes.length === 1);
    expect(h.outcomes[0]).toEqual({ taskId: 'task:p', id: 'r1', outcome: { answer: 'the answer' } });
    expect(readFileSync(join(h.dir, 'prompt'), 'utf8')).toContain('what does r1 do?');
    expect(h.runs.running()).toBe(0);
  });

  it('a crash reports failed with what it said', async () => {
    const h = harness('echo boom >&2; exit 3');
    h.runs.start('task:p', record('r1'));
    await until(() => h.outcomes.length === 1);
    const o = h.outcomes[0].outcome;
    expect('failed' in o && o.failed).toMatch(/boom/);
    expect('timedOut' in o && o.timedOut).toBeFalsy();
  });

  it('exit 0 with nothing said is a failure, not an empty answer', async () => {
    const h = harness('exit 0');
    h.runs.start('task:p', record('r1'));
    await until(() => h.outcomes.length === 1);
    expect('failed' in h.outcomes[0].outcome).toBe(true);
  });

  it('a hang is killed and reported timed-out', async () => {
    const h = harness('echo $$ > "$DIR/pid"; exec sleep 30', { timeoutMs: 300 });
    h.runs.start('task:p', record('r1'));
    await until(() => h.outcomes.length === 1, 30_000);
    const o = h.outcomes[0].outcome;
    expect('timedOut' in o && o.timedOut).toBe(true);
    // Under load the kill can land before the shell writes its pid; then it never reached the
    // `exec sleep`, and the reported outcome (sent on close) already proves it is gone.
    let pid: number | undefined;
    try { pid = Number(readFileSync(join(h.dir, 'pid'), 'utf8')); } catch {}
    if (pid) await until(() => !alive(pid), 30_000);
  }, slow(60_000));

  it('stopping the parent kills its runs and reports nothing; other parents keep theirs', async () => {
    const h = harness('echo $$ >> "$DIR/pids"; exec sleep 30');
    h.runs.start('task:a', record('r1'));
    h.runs.start('task:b', record('r2'));
    const pidsOf = () => { try { return readFileSync(join(h.dir, "pids"), "utf8"); } catch { return ""; } };
    await until(() => (pidsOf().match(/\n/g) ?? []).length === 2);
    h.runs.stopParent('task:a');
    await until(() => h.runs.running() === 1);
    expect(h.outcomes).toEqual([]);
    h.runs.stopParent('task:b');
    await until(() => h.runs.running() === 0);
    const pids = readFileSync(join(h.dir, 'pids'), 'utf8').trim().split('\n').map(Number);
    await until(() => pids.every(p => !alive(p)));
    expect(h.outcomes).toEqual([]);
  });

  it('past the limit runs queue, and start when a slot frees', async () => {
    const h = harness('read x; echo "done $x"', { limit: 1 });
    h.runs.start('task:p', record('r1'));
    h.runs.start('task:p', record('r2'));
    expect(h.runs.running()).toBe(1);
    expect(h.runs.queued()).toBe(1);
    await until(() => h.outcomes.length === 2);
    expect(h.outcomes.map(o => o.id)).toEqual(['r1', 'r2']);
  });

  it('a queued run of a stopped parent never starts', async () => {
    const h = harness('exec sleep 30', { limit: 1 });
    h.runs.start('task:a', record('r1'));
    h.runs.start('task:a', record('r2'));
    h.runs.stopParent('task:a');
    expect(h.runs.queued()).toBe(0);
    await until(() => h.runs.running() === 0);
  });

  it('the same record started twice runs once', () => {
    const h = harness('exec sleep 30');
    h.runs.start('task:p', record('r1'));
    h.runs.start('task:p', record('r1'));
    expect(h.runs.running() + h.runs.queued()).toBe(1);
    h.runs.stopParent('task:p');
  });
});

describe('research run must only read', () => {
  function guarded(body: string) {
    const { cmd, dir } = fakeCli(body);
    const tree = mkdtempSync(join(tmpdir(), 'research-tree-'));
    writeFileSync(join(tree, 'a.txt'), 'one\n');
    execFileSync(SEED.vcs.name, ['init', '-q'], { cwd: tree });
    execFileSync(SEED.vcs.name, ['add', '.'], { cwd: tree });
    const outcomes: ResearchOutcome[] = [];
    const runs = new ResearchRuns({
      cwd: tree,
      command: () => ({ cmd, args: [], env: { DIR: dir }, readOnlyRoot: tree }),
      report: (_t, _id, outcome) => void outcomes.push(outcome),
    });
    return { runs, outcomes };
  }

  it('a run that only reads the tree keeps its answer', async () => {
    const h = guarded('cat > /dev/null; cat a.txt');
    h.runs.start('task:p', record('r1'));
    await until(() => h.outcomes.length === 1);
    expect(h.outcomes[0]).toEqual({ answer: 'one' });
  });

  it('a run that writes a file is failed by fingerprint mismatch', async () => {
    const h = guarded('cat > /dev/null; echo x > new.txt; echo "the answer"');
    h.runs.start('task:p', record('r1'));
    await until(() => h.outcomes.length === 1);
    expect(h.outcomes[0]).toMatchObject({ failed: expect.stringMatching(/fingerprint changed/) });
  });
});
