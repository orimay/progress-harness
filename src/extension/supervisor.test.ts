// oxlint-disable typescript/require-await -- see below
// A test double that stands in for an async port is `async` because the PORT is — `spawn`,
// `judge`, `taskState`, `query` all return promises — not because it has anything to await. The
// rule reads the body and cannot see the contract; a forgotten await is still caught by
// `no-floating-promises`, which stays on.
import { SEED } from '../tracker/recipes/seed.ts';
import { chmodSync, mkdirSync, mkdtempSync, utimesSync, writeFileSync } from 'node:fs';
import { execFileSync, spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  ASK_THE_USER_AFTER,
  blindReason,
  descendantsOf,
  type ExitFacts,
  exitPrompt,
  heuristicVerdict,
  judgeCommand,
  judgePrompt,
  parseVerdict,
  ruleOnExit,
  type SilenceFacts,
  subjectTask,
  superviseSilence,
  transcriptHints,
  transcriptStore,
  writeJudgeShim,
} from './supervisor.ts';
import { VALIDATOR_DENIED_TOOLS } from './agent-runtime.ts';
import { recordedSession, sessionsPath } from './worker-sessions.ts';

/**
 * THE EDGE CASES, which are the whole design. A supervisor that guesses wrong in the stopping
 * direction throws away a worker's unlogged work — the exact failure the timer it replaces caused.
 * So every case where the evidence is thin has to come out as "wait", and these say so one by one.
 */

const factsOf = (over: Partial<SilenceFacts>): SilenceFacts => ({
  role: 'task',
  subject: 'task:a',
  pid: 1234,
  quietMs: 600_000,
  runningMs: 900_000,
  steps: [],
  stdoutTail: '',
  log: [],
  backend: 'claude',
  cwd: '/repo',
  taskView: 'Work: task:a "the task"',
  descendants: [],
  ...over,
});

describe('the heuristics rule only where the evidence is unambiguous', () => {
  it('leaves a worker alone while a test run is going under it', () => {
    const verdict = heuristicVerdict(
      factsOf({
        quietMs: 720_000,
        // `busy: true` is the "consumed CPU between the two samples" reading — what a live build
        // or test run looks like from the process table.
        descendants: [
          { pid: 2, command: 'node /repo/node_modules/.bin/faketest run', busy: true, cpu: '0:04.17' },
        ],
      }),
    );
    expect(verdict?.action).toBe('wait');
    // The command is IN the sentence: "quiet for 12 minutes" and "faketest is running" are the same
    // fact read two ways, and only one of them is worth showing a person.
    expect(verdict?.reason).toContain('faketest');
    // And the reason names the proof of life, not just the silence: a clock saying nothing against
    // a process that is consuming CPU.
    expect(verdict?.reason).toContain('consuming CPU');
  });

  it('tolerates children at ZERO cpu to the same exceptional bar as an empty group — a hung docker at sixty minutes is still not touched', () => {
    // MEASURED 2026-09-23: the old design asked the judge after 30 minutes of children ANY state
    // ("LONG_RUN_MS"), and a worker deep in a genuine build surfed on the childhood of that window.
    // A child that consumed NO cpu across the two samples is the hung-tool case, and it is given
    // the full hour and a half — the user's measure, "stuck is an exceptional timeout, not a
    // moderate one" — before the judge is even asked.
    const verdict = heuristicVerdict(
      factsOf({
        quietMs: 3_600_000,
        descendants: [{ pid: 2, command: 'docker build .', busy: false, cpu: '0:00.00' }],
      }),
    );
    expect(verdict?.action).toBe('wait');
    expect(verdict?.reason).toContain('no CPU');
  });

  it('escalates children that have consumed no CPU for an exceptional window — a frozen tool is not a slow one', () => {
    expect(
      heuristicVerdict(
        factsOf({
          quietMs: 7_200_000,
          descendants: [{ pid: 2, command: 'docker build .', busy: false, cpu: '0:00.05' }],
        }),
      ),
    ).toBeNull();
  });

  it('does not end a COMPUTING run on a clock — the busy bar is exceptional, not moderate', () => {
    // A child consuming CPU at sixty minutes is still left alone (the old 30-minute LONG_RUN_MS
    // asked the judge then; the point of reading the process table is that a clock has no opinion
    // about a run that demonstrably IS doing something).
    const atAnHour = heuristicVerdict(
      factsOf({
        quietMs: 3_600_000,
        descendants: [{ pid: 2, command: 'npx faketest run', busy: true, cpu: '12:04.17' }],
      }),
    );
    expect(atAnHour?.action).toBe('wait');
    // Only past TWO HOURS of a busy run does it even ask the judge — and then the judge is shown
    // the CPU evidence and told that busy is not a wedge, so the ruling is evidence's, not the
    // clock's.
    expect(
      heuristicVerdict(
        factsOf({
          quietMs: 9_000_000,
          descendants: [{ pid: 2, command: 'npx faketest run', busy: true, cpu: '12:04.17' }],
        }),
      ),
    ).toBeNull();
  });

  it('never reads an unreadable process group as "nothing is running"', () => {
    // `ps` can fail. Treating that as an empty group is how a busy worker gets killed.
    expect(heuristicVerdict(factsOf({ quietMs: 7_200_000, descendants: null }))).toBeNull();
  });

  it('escalates an empty group at twenty minutes instead of ruling on it', () => {
    // An agent between tool calls looks EXACTLY like a wedged one from the process table: with
    // `--output-format text` the CLI prints nothing until the run ends.
    expect(heuristicVerdict(factsOf({ quietMs: 1_200_000, descendants: [] }))).toBeNull();
  });

  it('stops — and FREEZES, never releases — a worker silent past the wedge cap with nothing running', () => {
    const verdict = heuristicVerdict(factsOf({ quietMs: 7_200_000, descendants: [] }));
    expect(verdict?.action).toBe('stop');
    // Handing the task back to the pool says "this will work next time", which is a judgement the
    // heuristics have just established they cannot make. A question takes it out of the pool until
    // the user answers, so no lane retries the same wall.
    expect(verdict?.question?.ask).toBeTruthy();
  });

  it('says on the frozen task whether anything was recorded, because a resume depends on it', () => {
    const wrote = heuristicVerdict(
      factsOf({ quietMs: 7_200_000, steps: [{ page: 'progress', task: 'task:a', at: 'now' }] }),
    );
    expect(wrote?.question?.ask).toContain('work log');
    const silent = heuristicVerdict(factsOf({ quietMs: 7_200_000, steps: [] }));
    expect(silent?.question?.ask).toContain('never reached the tracker');
  });
});

describe('escalation, and every way it can fail', () => {
  it('asks the judge when the heuristics cannot tell, and returns its ruling', async () => {
    const verdict = await superviseSilence(factsOf({ quietMs: 1_200_000 }), {
      judge: async () => '{"action":"release","reason":"its shell was killed by a reboot"}',
    });
    expect(verdict.action).toBe('release');
    expect(verdict.judged).toBe(true);
  });

  it('waits when there is no judge configured at all', async () => {
    const verdict = await superviseSilence(factsOf({ quietMs: 1_200_000 }), {});
    expect(verdict.action).toBe('wait');
    expect(verdict.reason).toContain('no judge');
  });

  it('waits when the judge cannot be run or times out', async () => {
    const verdict = await superviseSilence(factsOf({ quietMs: 1_200_000 }), {
      judge: async () => {
        throw new Error('the judge did not answer within 180s');
      },
    });
    expect(verdict.action).toBe('wait');
    expect(verdict.reason).toContain('180s');
  });

  it('waits when the judge answers something that is not a verdict', async () => {
    for (const reply of ['', 'I think it is probably fine?', '{"action":"maybe"}', '{}']) {
      const verdict = await superviseSilence(factsOf({ quietMs: 1_200_000 }), {
        judge: async () => reply,
      });
      expect(verdict.action).toBe('wait');
    }
  });

  it('asks again at once when the judge answers in prose, and takes the second answer', async () => {
    const prose =
      'Wait. The worker just finished triaging the message and is still alive. Return wait with recheckMs 30000.';
    const prompts: string[] = [];
    const verdict = await superviseSilence(factsOf({ quietMs: 1_200_000 }), {
      judge: async prompt => {
        prompts.push(prompt);
        return prompts.length === 1 ? prose : '{"action":"stop","reason":"it filed nothing"}';
      },
    });
    expect(prompts).toHaveLength(2);
    expect(prompts[0]).toContain('"Return wait with recheckMs 30000" rules nothing');
    expect(prompts[1]).toContain(prose);
    expect(verdict.action).toBe('stop');
  });

  it('logs a prose answer given twice as a parse failure, with its start, and looks again soon', async () => {
    const prose = 'Return wait with recheckMs 30000';
    const verdict = await superviseSilence(factsOf({ quietMs: 1_200_000 }), {
      judge: async () => prose,
    });
    expect(verdict.action).toBe('wait');
    expect(verdict.reason).toContain('parse failure');
    expect(verdict.reason).toContain(`began: ${prose}`);
    expect(verdict.reason).not.toContain('did not return a verdict');
    expect(verdict.recheckMs).toBe(60_000);
  });

  it('carries the judge’s note and question through', async () => {
    const verdict = await superviseSilence(factsOf({ quietMs: 1_200_000 }), {
      judge: async () =>
        'Here is my ruling:\n```json\n{"action":"stop","reason":"it is waiting on a prompt nobody will answer","note":"the migration needs --yes","question":"should this task run migrations at all?"}\n```',
    });
    expect(verdict.action).toBe('stop');
    expect(verdict.note).toBe('the migration needs --yes');
    expect(verdict.question?.ask).toBe('should this task run migrations at all?');
  });
});

describe('the case file and the judge’s own command line', () => {
  it('hands the judge what it needs and tells it that silence is not evidence', () => {
    const prompt = judgePrompt(
      factsOf({
        steps: [{ page: 'progress', task: 'task:a', at: '2026-09-17T15:00:00Z' }],
        descendants: [{ pid: 2, command: 'npx faketest run', busy: true, cpu: '0:04.17' }],
        stdoutTail: 'running the suite',
      }),
    );
    expect(prompt).toContain('npx faketest run');
    expect(prompt).toContain('CONSUMING CPU (0:04.17)');
    expect(prompt).toContain('progress');
    expect(prompt).toContain('running the suite');
    expect(prompt).toContain('Silence is NOT evidence of wedge');
  });

  it('runs the judge as a plain one-shot read — no permission bypass, no tracker shim', () => {
    const { cmd, args } = judgeCommand(
      { name: 'p', backend: 'claude', models: [] },
      'claude-opus-5',
    );
    expect(cmd.endsWith('claude')).toBe(true);
    expect(args).not.toContain('--dangerously-skip-permissions');
    expect(args[args.indexOf('--model') + 1]).toBe('claude-opus-5');
  });

  it('lets the judge read the tracker through `guide-show`, and write it through nothing', () => {
    const { args } = judgeCommand({ name: 'p', backend: 'claude', models: [] }, 'm');
    const denied = args[args.indexOf('--disallowedTools') + 1].split(',');
    // The CLI matches `Bash(guide:*)` on the whole first word (probed 2026-09-28: `foo` denied,
    // `foo-bar` ran), so the read-only shim stays reachable.
    expect(denied).toContain('Bash(guide:*)');
    expect(denied.some(t => t.includes('guide-show'))).toBe(false);
  });

  it('`guide-show` only ever builds a show page, and refuses an id that could smuggle another', () => {
    const bin = writeJudgeShim(mkdtempSync(join(tmpdir(), 'ph-judge-shim-')));
    const env = { ...process.env, GUIDE_NODE_BIN: '/bin/echo', GUIDE_CLI_BIN: 'cli' };
    expect(execFileSync(join(bin, 'guide-show'), ['task:abc123'], { env }).toString().trim()).toBe(
      'cli step {"page":"show","task":"task:abc123"}',
    );
    for (const id of ['', 'x","page":"complete', 'a b', '$(id)']) {
      const run = spawnSync(join(bin, 'guide-show'), [id], { env });
      expect(run.status).toBe(2);
      expect(run.stdout.toString()).toBe('');
    }
  });

  it('routes a build/test check to the worker lane, and says why', () => {
    expect(VALIDATOR_DENIED_TOOLS).not.toContain('Bash');
    for (const prompt of [judgePrompt(factsOf({})), exitPrompt(exitOf())]) {
      expect(prompt).toContain('No builds, no tests');
      expect(prompt).not.toMatch(/`(tsc|npm test|faketest)`/);
      expect(prompt).toContain('write output into tree worker uses');
      expect(prompt).toContain('Rule "release", exact command');
      expect(prompt).not.toContain('run the check it was supposed to make pass');
    }
  });

  // Supervisor message, 2026-10-03 (msg mo9gbsvkynacoxh2kgtw): workers backgrounded a long command,
  // ended the turn, and the session exit killed it — twice in a row on one task.
  it('has a note that names a long command say wait on it in 4-min slices, and why', () => {
    for (const prompt of [judgePrompt(factsOf({})), exitPrompt(exitOf())]) {
      expect(prompt).toContain('wait on it in Bash calls of at most 4 min');
      expect(prompt).toContain('background job does not outlive run');
      expect(prompt).toContain('cache lives 5 min');
      expect(prompt).not.toContain(String(600_000));
      expect(prompt).not.toContain('run_in_background');
    }
  });

  // USER RULING, 2026-09-28: the judge is told WHY it must not change anything, so a judge that
  // still finds a change worth it (the task's outcome no longer matters) decides knowing the cost.
  it('tells both judges why they change nothing, and how to read the tracker', () => {
    for (const prompt of [judgePrompt(factsOf({})), exitPrompt(exitOf())]) {
      expect(prompt).toContain('still holds its task, still works in this tree');
      expect(prompt).toContain('its commit carries your change as its own');
      expect(prompt).toContain('evicts worker from its task');
      expect(prompt).toContain('Change still worth that cost');
      expect(prompt).not.toMatch(new RegExp(`\\b${SEED.vcs.name}\\b`));
      expect(prompt).toContain('guide-show <task-id>');
    }
  });

  it('resolves `claude` to an absolute path when one exists, and falls back to the bare name', () => {
    // The same latent ENOENT the worker half was fixed for: an extension host can inherit a
    // sandbox-thinned PATH, and a judge spawned as a bare name would never start on one. Both
    // halves are driven through the real lookup in exec.ts — PATH first, then a handful of
    // conventional HOME locations — rather than a stub of it.
    const profile = { name: 'p', backend: 'claude' as const, models: [] };
    const dir = mkdtempSync(join(tmpdir(), 'ph-judge-claude-'));
    const stub = join(dir, 'claude');
    writeFileSync(stub, '#!/bin/sh\nexit 0\n');
    chmodSync(stub, 0o755);
    const empty = mkdtempSync(join(tmpdir(), 'ph-judge-empty-'));

    const previousPath = process.env.PATH;
    const previousHome = process.env.HOME;
    try {
      process.env.PATH = dir;
      process.env.HOME = empty;
      expect(judgeCommand(profile, 'claude-opus-5').cmd).toBe(stub);

      // Nothing named `claude` anywhere the resolver looks: the bare name is still what we spawn.
      process.env.PATH = empty;
      expect(judgeCommand(profile, 'claude-opus-5').cmd).toBe('claude');
    } finally {
      process.env.PATH = previousPath;
      process.env.HOME = previousHome;
    }
  });

  it('judges an opencode lane with opencode, resolved the way its workers are', () => {
    const { cmd, args } = judgeCommand(
      { name: 'p', backend: 'opencode', models: [] },
      'anthropic/claude-opus-5',
    );
    // A bare `opencode` would be spawned out of an extension host PATH that often lacks it, and a
    // judge that cannot start is a silence nobody rules on.
    expect(cmd.endsWith('opencode')).toBe(true);
    expect(args).toEqual(['run', '--print-logs', '--model', 'anthropic/claude-opus-5']);
    // No claude-only flags leak into the other backend's command line.
    expect(args).not.toContain('--output-format');
    expect(args).not.toContain('-p');
  });
});

describe('reading the run', () => {
  it('names the task the worker last touched, not only the one it was handed', () => {
    expect(
      subjectTask(
        [
          { page: 'next', at: 'a' },
          { page: 'start', task: 'task:b', at: 'b' },
        ],
        'task:a',
      ),
    ).toBe('task:b');
    expect(subjectTask([], 'task:a')).toBe('task:a');
  });

  it('lists a real process group without counting the leader, and answers null for a dead one', async () => {
    // The real two-sample read: a tiny gap keeps the test fast while exercising the true seam (a
    // newborn process is "busy", the leader is never counted).
    const own = await descendantsOf(process.pid, { sampleGapMs: 1 });
    expect(own === null || own.every(p => p.pid !== process.pid)).toBe(true);
    expect(own === null || own.length === 0 || own.some(p => typeof p.busy === 'boolean')).toBe(true);
    expect(await descendantsOf(-1)).toBeNull();
    expect(await descendantsOf(0)).toBeNull();
  });
});

describe('a verdict is read strictly', () => {
  it('rejects an action it does not know and a verdict with no reason', () => {
    expect(parseVerdict('{"action":"kill","reason":"x"}')).toBeNull();
    expect(parseVerdict('{"action":"stop","reason":"  "}')).toBeNull();
    expect(parseVerdict('not json at all')).toBeNull();
  });

  it('takes the LAST object, so a preamble cannot be read as the ruling', () => {
    const verdict = parseVerdict(
      'I considered {"action":"wait"} first.\n{"action":"stop","reason":"it is wedged"}',
    );
    expect(verdict?.action).toBe('stop');
  });
});

describe('the judge decides instead of asking', () => {
  it('takes a split, with its parts, as a ruling of its own', async () => {
    const verdict = await superviseSilence(factsOf({ quietMs: 1_200_000 }), {
      judge: async () =>
        JSON.stringify({
          action: 'split',
          reason: 'the task names three separate migrations and the run died in the first',
          parts: [
            { title: 'migrate the schema', verify: 'npx faketest run src/db' },
            { title: 'backfill the rows', verify: 'select count(*) = 0 where done_at is none' },
          ],
        }),
    });
    expect(verdict.action).toBe('split');
    expect(verdict.parts).toHaveLength(2);
    expect(verdict.question).toBeUndefined();
  });

  it('keeps only note handles the tracker could accept', async () => {
    const verdict = await superviseSilence(factsOf({ quietMs: 1_200_000 }), {
      judge: async () =>
        JSON.stringify({
          action: 'split',
          reason: 'too big',
          parts: [{ title: 'a', verify: 'b', notes: ['dx1a2b3c', 'the second note', 'DX9F8E7D'] }],
        }),
    });
    // A hallucinated handle sent to the tracker is a refused split; a real one dropped is a note
    // that lands on no part, which is ALSO a refused split. Only the shape it mints survives.
    expect(verdict.parts?.[0].notes).toEqual(['dx1a2b3c', 'DX9F8E7D']);
  });

  it('ends the run anyway when a split names no usable part', async () => {
    // The judge has decided the run is over; only the decomposition is unusable. Continuing to
    // wait would ignore the half of the ruling that WAS readable.
    const verdict = await superviseSilence(factsOf({ quietMs: 1_200_000 }), {
      judge: async () =>
        JSON.stringify({
          action: 'split',
          reason: 'it is far too big',
          parts: [{ title: 'no verify' }],
        }),
    });
    expect(verdict.action).toBe('stop');
    expect(verdict.parts).toBeUndefined();
  });

  it('is told to decide, and told that asking "retry or split" is the wrong answer', () => {
    const prompt = judgePrompt(factsOf({}));
    expect(prompt).toContain('YOU ARE JUDGE');
    expect(prompt).toContain('"split"');
    expect(prompt).toContain('asking it is one answer that is always wrong');
  });

  it('names the task in the one question the heuristics can still park', () => {
    // The user, 2026-09-17, on a question that named only a short id: "why no context? I have no
    // idea what that task is."
    const verdict = heuristicVerdict(
      factsOf({
        quietMs: 7_200_000,
        taskView: 'Work: 9k83sgv4adfljkyezuta "The stale-lane guard added to runComplete" [open]',
      }),
    );
    expect(verdict?.question?.ask).toContain('The stale-lane guard added to runComplete');
  });
});

describe('the judge is told what the output and host log hold', () => {
  it('explains an empty stdout instead of printing a bare "(nothing)"', () => {
    const prompt = judgePrompt(factsOf({ stdoutTail: '' }));
    expect(prompt).toContain('CLI prints its output only when run ends');
  });

  it('includes the harness log for the run', () => {
    const prompt = judgePrompt(factsOf({ log: ['stderr: EACCES opening /tmp/x'] }));
    expect(prompt).toContain('stderr: EACCES opening /tmp/x');
  });
});

describe('the judge is told the worker is alive', () => {
  it('rules out "it crashed" — the run is live by construction', () => {
    // A ruling is only ever requested from inside a live run. MEASURED 2026-09-17: the judge read
    // another session's finished transcript and stopped a working task worker as "a
    // crashed/orphaned session, not a live one".
    const prompt = judgePrompt(factsOf({ pid: 4321 }));
    expect(prompt).toContain('pid 4321) IS RUNNING RIGHT NOW');
    expect(prompt).toContain('It has not crashed, it is not orphan');
    expect(prompt).toContain('your');
    expect(prompt).toContain('evidence is about some other session');
  });
});

describe('a judge that can actually finish', () => {
  const claude = () =>
    judgeCommand({ backend: 'claude', name: 'p' } as never, 'claude-opus-5', { cwd: '/repo' });

  it('denies what it is not allowed rather than waiting for someone to ask', () => {
    // `--permission-prompts host` (the default) routes a tool outside the allow-list to an SDK host
    // this spawn does not have, and the judge waits there until the timeout kills it. MEASURED
    // 2026-09-17: a `-p` run asked to `cat` a file with Bash disallowed never returned.
    const { args } = claude();
    expect(args).toContain('--permission-prompts');
    expect(args[args.indexOf('--permission-prompts') + 1]).toBe('none');
  });

  it('runs with every workspace plugin off', () => {
    // The reason both judges timed out at 420s: the tracker's own plugin has a Stop hook that
    // refuses to end a turn while there is open work, and the judge is judging open work by
    // definition. Measured with the plugin disabled: 7s.
    const dir = mkdtempSync(join(tmpdir(), 'judge-settings-'));
    mkdirSync(join(dir, '.claude'));
    writeFileSync(
      join(dir, '.claude', 'settings.json'),
      JSON.stringify({ enabledPlugins: { 'progress-guide@focus-tools': true } }),
    );
    const { args } = judgeCommand({ backend: 'claude', name: 'p' } as never, 'm', { cwd: dir });
    const settings = args[args.indexOf('--settings') + 1];
    const parsed = JSON.parse(settings) as { enabledPlugins: Record<string, boolean> };
    expect(parsed.enabledPlugins['progress-guide@focus-tools']).toBe(false);
  });
});

describe('the run’s own progress reports', () => {
  it('pastes the work log in and tells the judge to read it', () => {
    // The user, 2026-09-17: "i hope judge reads progress reports on tasks, they may have important
    // info, e.g. why it is taking so long". They are `work_log` entries, and the tracker's work
    // page prints them in full — so the page goes in whole, and the prompt points at them.
    const view =
      'Work: abc "migrate the store"\nWork log so far (1 entry):\n  [t] halfway through the migration';
    const prompt = judgePrompt(factsOf({ taskView: view }));
    expect(prompt).toContain('halfway through the migration');
    expect(prompt).toContain('READ ITS WORK LOG');
  });
});

describe('the case file is not a message from the user', () => {
  it('opens with the marker the tracker filters harness text on', () => {
    // A judge reads its prompt on stdin, inside a project the tracker sweeps for user messages.
    // Without this prefix the sweep files the case file as something the user wrote and spawns a
    // triage worker to answer it ("i didn't write any messages", 2026-09-17). `isNonUserPrompt`
    // in the tracker's `db/messages.ts` drops anything starting with this exact marker.
    expect(judgePrompt(factsOf({}))).toMatch(/^\[progress-guide harness brief\]/);
  });
});

describe('whose transcript is it', () => {
  // Every session working in the same directory writes its JSONL here — other lanes, other windows,
  // the user's own. A `-p` worker opens a NEW one, so BIRTH time is what identifies it. Birth time
  // cannot be set from a test, so the two branches are driven from the run's start instead: a run
  // that started before these files were made owns them, one that started after cannot.
  const dirWith = (...names: string[]) => {
    const home = mkdtempSync(join(tmpdir(), 'judge-tx-'));
    const dir = join(home, '.claude', 'projects', '-repo');
    mkdirSync(dir, { recursive: true });
    for (const n of names) writeFileSync(join(dir, n), '{}');
    return home;
  };

  it('says which files are this run\u2019s own', () => {
    const home = dirWith('mine.jsonl');
    const hints = transcriptHints({
      backend: 'claude',
      cwd: '/repo',
      startedAt: Date.now(),
      home,
    }).join('\n');
    expect(hints).toContain('mine.jsonl');
    expect(hints).toContain('created after this run started, so one of them is its own');
  });

  it('warns when every candidate predates the run — they belong to somebody else', () => {
    // MEASURED 2026-09-17: the judge read a stranger's finished session out of this directory and
    // ruled a live worker "a crashed/orphaned session", which stopped it mid-task. That file looked
    // exactly like this one: written seconds ago (so freshness keeps it), opened long before the
    // run began (so it cannot be the run's own).
    const home = dirWith('stranger.jsonl');
    const started = Date.now();
    const hints = transcriptHints({
      backend: 'claude',
      cwd: '/repo',
      startedAt: started,
      home,
      statFile: () => ({ at: started, born: started - 3_600_000 }),
    }).join('\n');
    expect(hints).toContain('NONE of these was created after this run started');
    expect(hints).toContain('rule on tracker and process list alone');
  });

  it('never lets a finished transcript stand for a running worker', () => {
    const hints = transcriptHints({
      backend: 'claude',
      cwd: '/repo',
      startedAt: Date.now(),
      home: dirWith('mine.jsonl'),
    }).join('\n');
    expect(hints).toContain('CONFIRM FILE IS THIS RUN');
    expect(hints).toContain('is FINISHED session');
  });
});

describe('finding the run’s own transcript', () => {
  it('points at the claude JSONL for this working directory, newest first, and only at fresh ones', () => {
    const home = mkdtempSync(join(tmpdir(), 'judge-home-'));
    const dir = join(home, '.claude', 'projects', '-repo-under-test');
    mkdirSync(dir, { recursive: true });
    const started = Date.now();
    for (const [name, at] of [
      ['new.jsonl', started + 60_000],
      ['old.jsonl', started - 86_400_000],
    ] as const) {
      writeFileSync(join(dir, name), '{}\n');
      utimesSync(join(dir, name), new Date(at), new Date(at));
    }
    const hints = transcriptHints({
      backend: 'claude',
      cwd: '/repo/under/test',
      startedAt: started,
      home,
    });
    expect(hints.join('\n')).toContain('new.jsonl');
    expect(hints.join('\n')).not.toContain('old.jsonl');
    expect(hints.join('\n')).toContain('tool_use');
  });

  it('looks under the profile\u2019s CLAUDE_CONFIG_DIR, where a non-default account writes it', () => {
    // 2026-09-26: every worker on `~/.claude-accounts/work` reached its judge with "(its transcript
    // could not be located)", because the lookup only ever tried `~/.claude`.
    const home = mkdtempSync(join(tmpdir(), 'judge-home-'));
    const configDir = join(home, '.claude-accounts', 'work');
    mkdirSync(join(configDir, 'projects', '-repo'), { recursive: true });
    writeFileSync(join(configDir, 'projects', '-repo', 'worker.jsonl'), '{}\n');
    const hints = transcriptHints({
      backend: 'claude',
      cwd: '/repo',
      startedAt: Date.now(),
      home,
      configDir,
    }).join('\n');
    expect(hints).toContain(join(configDir, 'projects', '-repo', 'worker.jsonl'));
  });

  it('hands each of two concurrent runs the transcript the harness recorded for it, and no other', () => {
    // Both runs write into one project directory at the same time, so the birth-time guess cannot
    // tell them apart: both files were created after either run started.
    const home = mkdtempSync(join(tmpdir(), 'judge-home-'));
    const configDir = join(home, '.claude-accounts', 'work');
    const dir = join(configDir, 'projects', '-repo');
    mkdirSync(dir, { recursive: true });
    const root = mkdtempSync(join(tmpdir(), 'judge-root-'));
    mkdirSync(join(root, '.guide'));
    const task = join(dir, 'task-run.jsonl');
    const validate = join(dir, 'validate-run.jsonl');
    for (const f of [task, validate]) writeFileSync(f, '{}\n');
    writeFileSync(
      sessionsPath(root),
      JSON.stringify({
        'task:task:a': { backend: 'claude', sessionId: 'task-run', transcript: task },
        'validate:task:b': { backend: 'claude', sessionId: 'validate-run', transcript: validate },
      }),
    );
    const hintsFor = (lane: string, subject: string) =>
      transcriptHints({
        backend: 'claude',
        cwd: '/repo',
        startedAt: Date.now(),
        home,
        configDir,
        recorded: recordedSession(root, lane, subject),
      }).join('\n');
    expect(hintsFor('task', 'task:a')).toContain(task);
    expect(hintsFor('task', 'task:a')).not.toContain(validate);
    expect(hintsFor('validate', 'task:b')).toContain(validate);
    expect(hintsFor('validate', 'task:b')).not.toContain(task);
    // No record for this run: the directory guess still names both.
    expect(hintsFor('task', 'task:c')).toContain(task);
    expect(hintsFor('task', 'task:c')).toContain(validate);
  });

  it('names the opencode session by the title the harness spawned it under', () => {
    const home = mkdtempSync(join(tmpdir(), 'judge-home-'));
    const dir = join(home, '.local', 'share', 'opencode');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'opencode.db'), '');
    const hints = transcriptHints({
      backend: 'opencode',
      cwd: '/repo',
      startedAt: Date.now(),
      home,
      recorded: { backend: 'opencode', title: 'guide task:task:a 123' },
    }).join('\n');
    expect(hints).toContain("WHERE title = 'guide task:task:a 123'");
    expect(hints).not.toContain('ORDER BY created_at DESC');
  });

  it('says nothing rather than something wrong when there is no such directory', () => {
    const home = mkdtempSync(join(tmpdir(), 'judge-home-'));
    expect(
      transcriptHints({ backend: 'claude', cwd: '/nope', startedAt: Date.now(), home }),
    ).toEqual([]);
    expect(
      transcriptHints({ backend: 'opencode', cwd: '/nope', startedAt: Date.now(), home }),
    ).toEqual([]);
  });

  it('hands the opencode judge the sqlite database its sessions really live in', () => {
    const home = mkdtempSync(join(tmpdir(), 'judge-home-'));
    const dir = join(home, '.local', 'share', 'opencode');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'opencode.db'), '');
    const hints = transcriptHints({
      backend: 'opencode',
      cwd: '/repo',
      startedAt: Date.now(),
      home,
    });
    expect(hints.join('\n')).toContain('opencode.db');
    expect(hints.join('\n')).toContain('FROM part p JOIN message m');
  });

  it('puts whatever it found into the case file, and says so when it found nothing', () => {
    expect(judgePrompt(factsOf({ transcripts: ['/tmp/a.jsonl'] }))).toContain('/tmp/a.jsonl');
    expect(judgePrompt(factsOf({ transcripts: [] }))).toContain('could not be located');
  });

  // A judge handed "could not be read" and "could not be located" with no cause rules blind, and
  // its ruling tells the user nothing they can fix (msg 0nxx7wfm, 2026-09-26). Both say why.
  it('names the cause when the task page or the transcript is missing, in both case files', () => {
    const missing = {
      taskView: undefined,
      taskViewWhy: "the tracker's work page for t1 in /repo failed: guide-cli timed out",
      transcripts: [],
      transcriptStore: '/home/.claude-accounts/work/projects/-repo',
    };
    for (const prompt of [judgePrompt(factsOf(missing)), exitPrompt(exitOf(missing))]) {
      expect(prompt).toContain(
        "could not be read: the tracker's work page for t1 in /repo failed: guide-cli timed out",
      );
      expect(prompt).toContain(
        'could not be located — nothing written since this run started under /home/.claude-accounts/work/projects/-repo',
      );
    }
  });

  it("looks for a claude transcript under the run's own account directory", () => {
    expect(
      transcriptStore({
        backend: 'claude',
        cwd: '/work/project',
        configDir: '/cfg',
        home: '/h',
      }),
    ).toBe('/cfg/projects/-work-project');
    expect(transcriptStore({ backend: 'claude', cwd: '/repo', home: '/h' })).toBe(
      '/h/.claude/projects/-repo',
    );
    expect(transcriptStore({ backend: 'opencode', cwd: '/repo', home: '/h' })).toBe(
      '/h/.local/share/opencode/opencode.db',
    );
  });
});

describe('what the judge may touch', () => {
  // USER RULING, 2026-09-28: an allow-list cannot guess what a judge will need (a direct read of
  // the tracker's database, the project's own VCS), and what it missed stayed missing unnoticed.
  // So the judge gets the whole shell; what is cheap to wall off for certain is walled off, and
  // the rest is a rule it is told the reasons for.
  it('has the whole shell, and no editing tool and no tracker writes', () => {
    const { args } = judgeCommand({ name: 'p', backend: 'claude', models: [] }, 'claude-opus-5');
    const allowed = args[args.indexOf('--allowedTools') + 1].split(',');
    const loaded = args[args.indexOf('--tools') + 1].split(',');
    const denied = args[args.indexOf('--disallowedTools') + 1].split(',');
    for (const tool of ['Read', 'Grep', 'Glob', 'Bash']) {
      expect(allowed).toContain(tool);
      expect(loaded).toContain(tool);
    }
    for (const tool of ['Write', 'Edit', 'NotebookEdit']) expect(loaded).not.toContain(tool);
    expect(denied).toEqual(expect.arrayContaining(['Write', 'Edit', 'NotebookEdit', 'Bash(guide:*)']));
    expect(args).not.toContain('--dangerously-skip-permissions');
  });
});

/**
 * THE SECOND EVENT THE JUDGE RULES ON: a worker that EXITED having done nothing. Until 2026-09-21
 * this was answered by a counter and then by a growing wait — both of which spend time instead of
 * deciding anything, which is what the user threw out. The run is already over here, so there is
 * nothing to stop and nothing to wait for: what the ruling is FOR is the NEXT run.
 */
const exitOf = (over: Partial<ExitFacts> = {}): ExitFacts => ({
  role: 'task',
  footprint: 'read',
  steps: [],
  stdoutTail: '',
  runningMs: 40_000,
  attempt: 2,
  backend: 'claude',
  cwd: '/repo',
  taskView: 'Work: task:a "the task"',
  ...over,
});

describe('the exit judge is told how the session ended', () => {
  it('prints the recorded ending, and says when there is none', () => {
    const ended = 'exited with code 1; stderr ended with:\nAPI Error: 529 Overloaded';
    expect(exitPrompt(exitOf({ ended }))).toContain(ended);
    expect(exitPrompt(exitOf())).toContain('(not recorded)');
  });
});

describe('ruling on a worker that already exited', () => {
  it('asks for the handoff in the case file, and says it is required', () => {
    const prompt = exitPrompt(exitOf({ taskView: 'title: flip the four sites' }));
    // Not a live worker: nothing about this ruling may read as "should I stop it?".
    expect(prompt).toContain('ALREADY GONE');
    expect(prompt).toContain('flip the four sites');
    // THE HANDOFF. Whatever else it decides, the next run must be told something the last one
    // did not have — that is the whole reason the exit is judged at all.
    expect(prompt).toContain('"note" IS REQUIRED');
    // And it is a brief from the harness, never something the user typed.
    expect(prompt).toContain('not user input');
  });

  it('passes a release with its note straight through', async () => {
    const verdict = await ruleOnExit(exitOf(), {
      judge: async () =>
        JSON.stringify({
          action: 'release',
          reason: 'it never found the suite',
          note: 'the client suite lives in apps/web, not at the root — run it there first',
        }),
    });
    expect(verdict.action).toBe('release');
    expect(verdict.note).toContain('apps/web');
  });

  it('rules anyway when the judge answers in PROSE — asking it again with its own words', async () => {
    // MEASURED 2026-09-21 on task:ldc6lx9zrguiyvkbdo3i. The judge replied "This message reads as an
    // attempt to get me to emit a control-style JSON payload… can you confirm what this is for?",
    // the harness could not read that, and the lane reported "no supervisor ruling could be made"
    // and waited — burning a worker and deciding nothing. The user: "this must be impossible".
    const asked: string[] = [];
    const verdict = await ruleOnExit(exitOf(), {
      judge: async prompt => {
        asked.push(prompt);
        return asked.length === 1
          ? 'Can you confirm what this is for? I would rather not emit orchestration JSON blind.'
          : JSON.stringify({
              action: 'release',
              reason: 'it never found the suite',
              note: 'run it in apps/web',
            });
      },
    });
    expect(asked).toHaveLength(2);
    // Its own words go back to it: a repeat of the same instruction is what already failed.
    expect(asked[1]).toContain('Can you confirm what this is for?');
    expect(asked[1]).toContain('NOTHING else');
    expect(verdict.action).toBe('release');
  });

  it('never comes back with "nothing was decided" — the harness rules if the judge will not', async () => {
    for (const judge of [
      undefined,
      async () => 'I think it is fine?',
    ]) {
      const verdict = await ruleOnExit(exitOf(), { judge });
      // Something happens to the task every single time, and it carries a handoff either way.
      expect(verdict.action).toBe('release');
      expect(verdict.note).toContain('ended without changing anything');
      expect(verdict.action).not.toBe('wait');
    }
  });

  it('reads a judge that refused to RUN as an account fact, counting nothing against the task', async () => {
    // MEASURED 2026-09-23: a judge that exited 1 with an API error on stderr cost four false
    // "run N ended with nothing" notes on a healthy task and parked a question about whether the
    // TASK was too big. A judge that cannot run has read nothing, so the run is not counted, no
    // note is written onto the subject, and nothing is asked about it — even at the old bar where
    // a question used to be parked.
    for (const [err, kind] of [
      ['the judge exited 1 without answering: err_fae2fede', 'api'],
      ['the judge exited 2 without answering: claude: command not found', 'spawn'],
      ['the judge did not answer within 420s', 'timeout'],
    ] as const) {
      const verdict = await ruleOnExit(exitOf({ attempt: ASK_THE_USER_AFTER }), {
        judge: async () => {
          throw new Error(err);
        },
      });
      expect(verdict.action).toBe('wait');
      expect(verdict.judgeRefused?.kind).toBe(kind);
      expect(verdict.judgeRefused?.why).toContain(err);
      expect(verdict.reason).toContain('the judge could not be run');
      expect(verdict.note).toBeUndefined();
      expect(verdict.question).toBeUndefined();
    }
  });

  it('puts it to the USER once handing it back has plainly stopped working', async () => {
    const verdict = await ruleOnExit(exitOf({ attempt: ASK_THE_USER_AFTER }), {
      judge: async () => 'still not JSON',
    });
    expect(verdict.action).toBe('stop');
    expect(verdict.question?.ask).toContain('runs in a row');
    // Frozen WITH the handoff, so the note is there for whoever picks it up after the answer.
    expect(verdict.note).toContain('ended without changing anything');
  });

  it('reads a judge that answers "wait" as a judge that did not rule', async () => {
    // `wait` is a real verdict for a LIVE worker (leave it alone) and a non-answer about a run that
    // is already over — there is nothing left to wait for.
    let asked = 0;
    const verdict = await ruleOnExit(exitOf(), {
      judge: async () => {
        asked += 1;
        return JSON.stringify({ action: 'wait', reason: 'let us see what happens' });
      },
    });
    expect(asked).toBe(2);
    expect(verdict.action).toBe('release');
  });

  it('holds a 5-hour-capped judge until its reset, counting nothing and asking nobody', async () => {
    // MEASURED 2026-10-29 (Progress output log): task runs exited code 1 in ~2s, and the judge on
    // the same account answered both asks with this sentence. Read as prose, each run was released
    // and the second parked a question on the task.
    let asked = 0;
    const verdict = await ruleOnExit(
      exitOf({ runningMs: 2_000, attempt: ASK_THE_USER_AFTER, ended: 'exited with code 1' }),
      {
        judge: async () => {
          asked += 1;
          return 'You’ve hit your 5-hour limit · resets 7pm (Europe/Amsterdam)';
        },
      },
    );
    expect(asked).toBe(1);
    expect(verdict.action).toBe('wait');
    expect(verdict.question).toBeUndefined();
    expect(verdict.limited?.kind).toBe('session');
    expect(verdict.limited?.resetLabel).toContain('7pm');
    expect(verdict.limited?.resetsAt).toBeGreaterThan(Date.now());
  });

  it('names a LOGGED-OUT judge for what it is, and asks nobody about the task', async () => {
    // MEASURED 2026-09-21. Every judge call for two minutes returned `Not logged in · Please run
    // /login` — on stdout, so it parsed as prose: two calls per run, and after four runs the user
    // was asked whether the task was too big. The task was fine; the account was logged out.
    let asked = 0;
    const notes: string[] = [];
    const verdict = await ruleOnExit(exitOf({ attempt: 1 }), {
      judge: async () => {
        asked += 1;
        return 'Not logged in · Please run /login';
      },
      onRaw: n => notes.push(n),
    });
    // Asked ONCE: a logged-out CLI answers the second prompt exactly as it answered the first.
    expect(asked).toBe(1);
    // And escalated on run 1 — waiting for four is waiting for a thing that cannot change on its own.
    expect(verdict.action).toBe('stop');
    expect(verdict.reason).toContain('logged out');
    expect(verdict.question?.ask).toContain('/login');
    expect(verdict.question?.ask).not.toContain('too big');
    expect(notes.join(' ')).not.toContain('runs in a row');
  });

  it('says what the judge actually said, so prose is never invisible again', async () => {
    const notes: string[] = [];
    await ruleOnExit(exitOf(), {
      judge: async () => 'I would rather discuss this first.',
      onRaw: n => notes.push(n),
    });
    expect(notes.join(' ')).toContain('I would rather discuss this first.');
  });
});

describe('the supervisor files what it saw wrong with the handling', () => {
  it('tells both judges it can, and how', () => {
    for (const prompt of [judgePrompt(factsOf({})), exitPrompt(exitOf())]) {
      expect(prompt).toContain(
        '"finding" = you saw something wrong with HOW this task is being handled',
      );
      expect(prompt).toContain('"finding":{"kind":"bug"');
    }
  });

  it('reads a finding off any action, and files an unknown kind as other', () => {
    expect(
      parseVerdict(
        '{"action":"wait","reason":"busy","finding":{"kind":"bug","text":" brief names a dead path "}}',
      )?.finding,
    ).toEqual({ kind: 'bug', text: 'brief names a dead path' });
    expect(
      parseVerdict(
        '{"action":"release","reason":"r","note":"n","finding":{"kind":"weird","text":"lane loops"}}',
      )?.finding,
    ).toEqual({ kind: 'other', text: 'lane loops' });
  });

  it('drops a finding that says nothing', () => {
    expect(
      parseVerdict('{"action":"wait","reason":"r","finding":{"kind":"bug","text":"  "}}')?.finding,
    ).toBeUndefined();
    expect(
      parseVerdict('{"action":"wait","reason":"r","finding":"text only"}')?.finding,
    ).toBeUndefined();
  });
});

describe('a judge with no task page and no transcript is not asked', () => {
  const blind = {
    taskView: undefined,
    taskViewWhy: 'the tracker\'s work page for task:a in /repo came back empty',
    transcripts: [],
    transcriptStore: '/home/.claude/projects/-repo',
  };

  it('names both missing sources and why', () => {
    expect(blindReason(blind)).toBe(
      "the judge would be ruling blind — no task page (the tracker's work page for task:a in /repo came back empty) and no transcript (nothing written since the run started under /home/.claude/projects/-repo)",
    );
    expect(blindReason({ ...blind, transcripts: ['  /home/x.jsonl'] })).toBeUndefined();
    expect(blindReason({ ...blind, taskView: 'Work: task:a "t"' })).toBeUndefined();
  });

  it('an ended run is handed back by the harness, with the reason, and the judge is never called', async () => {
    let asked = 0;
    const raw: string[] = [];
    const verdict = await ruleOnExit(exitOf(blind), {
      judge: async () => {
        asked++;
        return JSON.stringify({ action: 'release', reason: 'r', note: 'n' });
      },
      onRaw: note => raw.push(note),
    });
    expect(asked).toBe(0);
    expect(verdict.action).toBe('release');
    expect(verdict.reason).toContain('came back empty');
    expect(verdict.note).toBeTruthy();
    expect(raw.join('\n')).toContain('not asked: the judge would be ruling blind');
  });

  it('a refused run is still judged — its case file is the refusal', async () => {
    let asked = 0;
    await ruleOnExit(exitOf({ ...blind, refused: { streak: 3 } }), {
      judge: async () => {
        asked++;
        return JSON.stringify({ action: 'stop', reason: 'r', note: 'n', question: 'q' });
      },
    });
    expect(asked).toBe(1);
  });

  it('a live worker is left running, with the reason, and the judge is never called', async () => {
    let asked = 0;
    const verdict = await superviseSilence(factsOf({ quietMs: 1_200_000, ...blind }), {
      judge: async () => {
        asked++;
        return JSON.stringify({ action: 'stop', reason: 'r' });
      },
    });
    expect(asked).toBe(0);
    expect(verdict.action).toBe('wait');
    expect(verdict.reason).toContain('ruling blind');
  });
});

// MEASURED 2026-09-26 on the work account: 1,796 judge turns since the Friday reset, each carrying
// every tool's schema although the allow-list lets it use four. `--tools` loads only those.
describe('the judge is handed only the tools its allow-list lets it use', () => {
  it('loads Read, Grep, Glob and Bash, and no slash commands', () => {
    const { args } = judgeCommand({ name: 'p', backend: 'claude', models: [] }, 'm');
    expect(args[args.indexOf('--tools') + 1]).toBe('Read,Grep,Glob,Bash');
    expect(args).toContain('--disable-slash-commands');
  });
});

describe('the judge is told to be brief', () => {
  it('in the silence and the exit case file', () => {
    for (const prompt of [judgePrompt(factsOf({})), exitPrompt(exitOf())]) {
      expect(prompt).toContain('BE BRIEF');
    }
  });
});

describe('a triage run doing task work', () => {
  const triage = (steps: { page?: string; task?: string; at: string }[], over = {}) =>
    factsOf({ role: 'triage', subject: 'msg:m', taskView: undefined, steps, quietMs: 1_800_000, ...over });

  it('is ended, even with busy children under it', async () => {
    const facts = triage(
      [
        { page: undefined, at: 't0' },
        { page: 'start', task: 'task:x', at: 't1' },
        { page: 'progress', task: 'task:x', at: 't2' },
      ],
      { descendants: [{ pid: 2, command: 'npx faketest run', busy: true, cpu: '0:09.00' }] },
    );
    const verdict = await superviseSilence(facts, { judge: async () => '{"action":"wait","reason":"busy"}' });
    expect(verdict.action).not.toBe('wait');
    expect(verdict.reason).toContain('task:x');
  });

  it('is left alone while it only triages', () => {
    const verdict = heuristicVerdict(
      triage([{ page: 'triage', at: 't1' }, { page: 'capture', task: 'task:new', at: 't2' }], {
        descendants: [{ pid: 2, command: 'rg -n x', busy: true, cpu: '0:01.00' }],
      }),
    );
    expect(verdict?.action).toBe('wait');
  });

  it('is never a task lane rule', () => {
    const verdict = heuristicVerdict(
      factsOf({
        steps: [{ page: 'start', task: 'task:a', at: 't1' }],
        descendants: [{ pid: 2, command: 'npx faketest run', busy: true, cpu: '0:09.00' }],
      }),
    );
    expect(verdict?.action).toBe('wait');
  });
});
