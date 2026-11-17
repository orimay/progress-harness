import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { Profile } from '../shared/protocol.ts';
import { KNOWN_TOOLS, SEED } from '../tracker/recipes/seed.ts';
import { resetAgents } from './agents.ts';
import { type HarnessContext, runWorker } from './harness.ts';

/**
 * THE BRIEF'S STANDING RULES RIDE THE SYSTEM PROMPT, THE TASK RIDES THE PROMPT. MEASURED
 * 2026-10-02: the first user message of every worker session is written to the prompt cache fresh,
 * and the brief in it was ~4.4K of that write. A system prompt that is byte-identical across
 * sessions is read back from the cache instead — so this spawns real workers through a stub CLI and
 * reads back what each one was handed.
 */

const claude: Profile = { name: 'claude:default', backend: 'claude', models: [] };
const opencode: Profile = { name: 'oc', backend: 'opencode', models: [] };
const MARKER = '[progress-guide harness brief]';

/** A stub CLI, first on PATH, that writes down its argv and its stdin as JSON. */
function recordingCli(name: string): { dir: string; out: string } {
  const dir = mkdtempSync(join(tmpdir(), 'ph-brief-bin-'));
  const out = join(dir, 'seen.json');
  const bin = join(dir, name);
  writeFileSync(
    bin,
    [
      `#!${process.execPath}`,
      `const stdin = require('fs').readFileSync(0, 'utf8');`,
      `require('fs').writeFileSync(${JSON.stringify(out)}, JSON.stringify({ argv: process.argv.slice(2), stdin }));`,
    ].join('\n'),
  );
  chmodSync(bin, 0o755);
  return { dir, out };
}

const saved = {
  PATH: process.env.PATH,
  GUIDE_SPAWN_FILE: process.env.GUIDE_SPAWN_FILE,
  CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR,
  GUIDE_ENGINE: process.env.GUIDE_ENGINE,
};

afterEach(() => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  resetAgents();
});

async function spawn(
  profile: Profile,
  role: 'task' | 'validate' | 'triage',
  taskId: string,
  root: string = mkdtempSync(join(tmpdir(), 'ph-brief-root-')),
): Promise<{ argv: string[]; stdin: string; system?: string }> {
  const { dir, out } = recordingCli(profile.backend);
  process.env.PATH = `${dir}:${saved.PATH ?? ''}`;
  delete process.env.GUIDE_SPAWN_FILE;
  delete process.env.CLAUDE_CONFIG_DIR;
  // The brief reads the tracker on the throwaway root: in memory, or each spawn strands a daemon.
  process.env.GUIDE_ENGINE = 'mem';
  const ctx: HarnessContext = {
    askTool: 'board',
    assignments: {},
    guideCliBin: process.execPath, // must exist: `missingWorkerFiles` refuses to spawn otherwise
    nodeBin: process.execPath,
    projectRoot: root,
  };
  await runWorker(ctx, { role, profile, model: 'm' }, { role, taskId });
  const seen = JSON.parse(readFileSync(out, 'utf8')) as { argv: string[]; stdin: string };
  const at = seen.argv.indexOf('--append-system-prompt');
  return { ...seen, system: at === -1 ? undefined : seen.argv[at + 1] };
}

describe('a claude worker gets the standing rules as its system prompt', () => {
  it('sends the same system prompt to two tasks, and only the task on stdin', async () => {
    const a = await spawn(claude, 'task', 'task:aaa111');
    const b = await spawn(claude, 'task', 'task:bbb222');

    expect(a.system).toContain('LOG PROGRESS AFTER EACH REAL CHUNK');
    expect(a.system).toContain('Send progress call IN SAME MESSAGE as your next real tool call');
    expect(a.system).toContain('EASIEST: chain it into next Bash command');
    expect(a.system).toContain(
      'each turn, model re-reads whole conversation so far and is billed for all of it',
    );
    expect(a.system).toContain(
      'Turn with only progress log = one extra full read for one log line',
    );
    expect(a.system).toContain('log still written, nothing skipped');
    expect(a.system).toContain('NEVER LOAD SHARED MACHINE ON PURPOSE');
    expect(a.system).toContain('slow code under test instead');
    expect(a.system).toContain('Never write task or criterion that prescribes loading machine');
    expect(a.system).not.toContain('task:aaa111');
    // Whatever differs between two sessions would be written to the cache again in each of them.
    expect(b.system?.replace(/ph-brief-root-\w+/g, '')).toBe(
      a.system?.replace(/ph-brief-root-\w+/g, ''),
    );

    expect(a.stdin.startsWith(MARKER)).toBe(true);
    expect(a.stdin).toContain('task:aaa111');
    expect(a.stdin).not.toContain('LOG PROGRESS AFTER EACH REAL CHUNK');
  });

  it('names the validated task on stdin, not in the system prompt', async () => {
    const v = await spawn(claude, 'validate', 'task:ccc333');
    expect(v.system).toContain('ONE job, ONE task');
    expect(v.system).not.toContain('task:ccc333');
    expect(v.stdin.startsWith(MARKER)).toBe(true);
    expect(v.stdin).toContain('task:ccc333');
  });
});

describe('a criterion about the product is proven in the running product', () => {
  // USER RULING, 2026-11-09 (rkmwkz7xpw7vee67lfv5): a model reachable only from its tests passed.
  it('both the task worker and the validator are told so', async () => {
    for (const role of ['task', 'validate'] as const) {
      const w = await spawn(claude, role, 'task:ddd444');
      expect(w.system).toContain('REACHED, NOT STRANDED');
      expect(w.system).toContain('Work only its own tests reach = not done');
    }
  });

  it('both are shown "reachedFrom", splits are told to wire, the validator to follow the path', async () => {
    for (const role of ['task', 'validate'] as const) {
      const w = await spawn(claude, role, 'task:ddd444');
      expect(w.system).toContain('"reachedFrom"');
      expect(w.system).toContain('needs a sibling that connects it');
    }
    const v = await spawn(claude, 'validate', 'task:ddd444');
    expect(v.system).toContain('OPEN what each "reachedFrom" names');
  });

  it("the validator is briefed as the user's manual tester, the worker is not", async () => {
    const v = await spawn(claude, 'validate', 'task:ddd444');
    expect(v.system).toContain('ASSUME THE WORKER IS WRONG');
    expect(v.system).toContain('Tried hard and could not = satisfied, approve.');
    expect(v.system).toContain('it may be broken too, but do not stop at the happy path');
    expect(v.system).toContain('"acceptedBy"');
    expect(v.system).toContain('"request"');
    expect(v.system).toContain('A test file is "spec", never "run"');
    const w = await spawn(claude, 'task', 'task:ddd444');
    expect(w.system).not.toContain('ASSUME THE WORKER IS WRONG');
  });
});

describe('an opencode worker, which has no system prompt flag', () => {
  it('reads the task and the standing rules on stdin, marker first', async () => {
    const o = await spawn(opencode, 'task', 'task:ddd444');
    expect(o.system).toBeUndefined();
    expect(o.stdin.startsWith(MARKER)).toBe(true);
    expect(o.stdin).toContain('task:ddd444');
    expect(o.stdin).toContain('LOG PROGRESS AFTER EACH REAL CHUNK');
  });
});

/**
 * A worker copies the `complete` sample it was shown. MEASURED 2026-10-12 (token audit under
 * 9ptvq77m19ax5z6vxd5g): 9 completes refused for a missing `check`, copied from a sample that had
 * none. So every `complete` sample a task worker reads carries `check` and `acChecks`.
 */
describe('every complete sample in the worker brief is a completion the tracker accepts', () => {
  const samples = (text: string): string[] =>
    text.split('\n').filter(line => line.includes('{"page":"complete","task":"<id>"'));

  it('in the system prompt', async () => {
    const { system } = await spawn(claude, 'task', 'task:aaa111');
    const found = samples(system ?? '');
    expect(found.length).toBeGreaterThan(0);
    for (const line of found) {
      expect(line).toContain('"check":');
      expect(line).toContain('"acChecks":');
    }
  });

  it('in the agent doc', () => {
    const doc = readFileSync(join(import.meta.dirname, '..', 'agents', 'guide-worker.md'), 'utf8');
    const found = samples(doc);
    expect(found.length).toBeGreaterThan(1);
    for (const line of found) {
      expect(line).toContain('"check":');
      expect(line).toContain('"acChecks":');
    }
  });
});

/**
 * A validator cannot re-run a past red step: it may not edit files. MEASURED 2026-10-16
 *: with no recipe, validators asked the user "was the test seen failing first?"
 * 7 times on one task, and a pre-fix file swapped into the shared tree was committed by another lane.
 * The brief names reads of the fix commit's parent, and forbids the swap.
 */
describe('a validator proves a past red step by reading the pre-fix revision', () => {
  it('names reads of <c>^ that fail when false, and forbids swapping the old file back', async () => {
    const { system } = await spawn(claude, 'validate', 'task:eee555');
    expect(system).toContain(`${SEED.vcs.name} show <c>^:<path> | grep -q`);
    expect(system).toContain(`! ${SEED.vcs.name} show <c>^:<test> | grep -q`);
    expect(system).toMatch(/never .*pre-fix file.*working/i);
  });

  it('routes a red-before-fix claim through the red-green page, which reruns it in a copy', async () => {
    const { system } = await spawn(claude, 'validate', 'task:eee556');
    expect(system).toContain('{"page":"red-green"');
    expect(system).toMatch(/passes without the fix.*refused/i);
  });

  it('stays out of the task worker brief', async () => {
    const { system } = await spawn(claude, 'task', 'task:fff666');
    expect(system).not.toContain(`${SEED.vcs.name} show <c>^`);
  });
});

/**
 * A validator waits on its long check inside the run. Audit 2026-10-24 (10h): validators' `sleep 240`
 * was refused 4 times, their `until grep` wait loops were killed 5 times, and every turn that lost the
 * prompt cache in the window was a validator waiting on a background check.
 */
describe('a validator is told how to wait on a long check', () => {
  it('forbids a standalone sleep and waits on a background job in slices under 4 min', async () => {
    const { system } = await spawn(claude, 'validate', 'task:ggg777');
    expect(system).toContain('no standalone `sleep`');
    expect(system).toContain('CACHE LIVES 5 MIN');
    expect(system).toContain('No Bash call over 4 min');
    expect(system).toContain('nohup <cmd> > /tmp/<name>.log 2>&1 & echo $!');
    expect(system).toContain(
      'timeout 240 sh -c "while kill -0 <pid> 2>/dev/null; do sleep 5; done"',
    );
    expect(system).toContain('ENDING YOUR TURN ENDS YOUR RUN');
    expect(system).toContain('EVERY PROCESS YOU START IS KILLED AT RUN END');
  });

  it('does not send a validator to defer or keep a process past its run', async () => {
    const { system } = await spawn(claude, 'validate', 'task:hhh888');
    expect(system).not.toContain('{"page":"defer"');
    expect(system).not.toContain('$GUIDE_KEEP_FILE');
  });
});

/**
 * msg flxnk7bcrb63stgncy27: a validator wrote "lint not re-run by me", "CI gain unmeasured" and
 * approved. It validates the RESULT of the work and judges if the work is genuinely done.
 */
describe('a validator judges the result itself and may not approve what it did not re-run', () => {
  it('says so in the validate brief', async () => {
    const { system } = await spawn(claude, 'validate', 'task:iii999');
    expect(system).toContain('You validate the RESULT of the work itself');
    expect(system).toContain('"not re-run by me" or "unmeasured" = may NOT approve');
  });
});

/**
 * Every lane is told to be brief. User, 2026-10-24 (msg wbnquvhzc8pu4msnofhs): "each prompt could
 * benefit from 'be brief' instruction". Brevity is for chat only: tracker prose stays complete.
 */
describe('every lane is told to be brief, and not to shorten tracker prose', () => {
  const brief = (text: string | undefined): void => {
    expect(text).toContain('BE BRIEF');
    expect(text).toMatch(/evidence, acChecks, notes, answers, questions[^\n]*complete/);
  };

  it.each(['task', 'validate', 'triage'] as const)(
    'claude %s worker, in its system prompt',
    async role => {
      brief((await spawn(claude, role, 'task:iii999')).system);
    },
  );

  it.each(['task', 'validate', 'triage'] as const)('opencode %s worker, on stdin', async role => {
    brief((await spawn(opencode, role, 'task:jjj000')).stdin);
  });
});

/** Task 3s1sfe52nl5n77chfino: builder and validator briefs both state per-criterion proof, tool-neutral. */
describe('the per-criterion proof rule', () => {
  it('rides both the task and the validate brief, naming no library or tool', async () => {
    for (const role of ['task', 'validate'] as const) {
      const { stdin } = await spawn(claude, role, 'task:eee555');
      const line = stdin.split('\n').find(l => l.startsWith('EVERY CRITERION PROVEN ON ITS OWN'));
      expect(line).toBeDefined();
      expect(line).toContain('"exception"');
      expect(line).not.toMatch(new RegExp(`\\b(${[...KNOWN_TOOLS, 'npm'].join('|')})\\b`, 'i'));
    }
  });
});

/** Recipe that passes self-test: per-space base snapshot, refuses contribute where source moved too. */
const MERGING = {
  setup:
    'mkdir -p "$GUIDE_SPACE" "$GUIDE_SPACE.base" && cp -R "$GUIDE_SOURCE/." "$GUIDE_SPACE" && cp -R "$GUIDE_SOURCE/." "$GUIDE_SPACE.base"',
  contribute:
    'cd "$GUIDE_SPACE" && for f in *; do if ! cmp -s "$f" "$GUIDE_SPACE.base/$f" && ! cmp -s "$GUIDE_SOURCE/$f" "$GUIDE_SPACE.base/$f"; then exit 1; fi; done; cp -R "$GUIDE_SPACE/." "$GUIDE_SOURCE"',
  conflict:
    'cd "$GUIDE_SPACE" && for f in *; do if ! cmp -s "$f" "$GUIDE_SPACE.base/$f" && ! cmp -s "$GUIDE_SOURCE/$f" "$GUIDE_SPACE.base/$f"; then echo "$f"; fi; done',
  teardown: 'rm -rf "$GUIDE_SPACE" "$GUIDE_SPACE.base"',
};

function rootWith(recipe?: object, parallelOff = false): string {
  const root = mkdtempSync(join(tmpdir(), 'ph-brief-root-'));
  mkdirSync(join(root, '.guide'), { recursive: true });
  if (recipe) writeFileSync(join(root, '.guide', 'isolation-recipe.json'), JSON.stringify(recipe));
  writeFileSync(
    join(root, '.guide', 'parallel-state.json'),
    JSON.stringify({ parallel: !parallelOff, history: [], setupCostMs: 1 }),
  );
  return root;
}

describe('parallel and recipe blocks ride the task brief only while parallel is on', () => {
  const blocks = (s?: string) => ({
    parallel: /PARALLEL LANE:/.test(s ?? ''),
    weave: /RECIPE:/.test(s ?? ''),
  });

  it('passing recipe: brief has both blocks', async () => {
    const r = await spawn(claude, 'task', 'task:aaa111', rootWith(MERGING));
    expect(blocks(r.system)).toEqual({ parallel: true, weave: true });
  });

  it('no recipe: brief has neither', async () => {
    const r = await spawn(claude, 'task', 'task:aaa111', rootWith());
    expect(blocks(r.system)).toEqual({ parallel: false, weave: false });
  });

  it('failing recipe: brief has neither', async () => {
    const r = await spawn(claude, 'task', 'task:aaa111', rootWith({ ...MERGING, setup: 'exit 3' }));
    expect(blocks(r.system)).toEqual({ parallel: false, weave: false });
  });

  it('passing recipe but parallel switched off: brief has neither', async () => {
    const r = await spawn(claude, 'task', 'task:aaa111', rootWith(MERGING, true));
    expect(blocks(r.system)).toEqual({ parallel: false, weave: false });
  });

  it('triage brief never has them', async () => {
    const r = await spawn(claude, 'triage', 'task:aaa111', rootWith(MERGING));
    expect(blocks((r.system ?? '') + r.stdin)).toEqual({ parallel: false, weave: false });
  });
});
