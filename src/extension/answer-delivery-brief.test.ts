import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Profile } from '../shared/protocol.ts';
import { ArgvKind } from '../tracker/argv.ts';
import { createMemDb } from '../tracker/db/engine.ts';
import { insertTask } from '../tracker/db/tasks.ts';
import { shortId } from '../tracker/display.ts';
import { runStep } from '../tracker/step.ts';
import { resetAgents } from './agents.ts';
import { type HarnessContext, runWorker } from './harness.ts';
import { slow } from '../test-scale.ts';

/**
 * WHERE AN ANSWER AND WHERE A DECISION GO, IN THE TEXT A LANE WORKER ACTUALLY READS.
 *
 * Three user notes on k8j9965jo8vubd6an15r (dx0eaa2c, dx224631, dxc57a36, all 2026-10-07) report
 * the same loss: the worker wrote its reply into an `enrich` note and the user never received it.
 * Nothing in the brief named either route, so the worker used the one page it already knew.
 *
 * The rule now lives in FOUR places a worker reads at task start, and each is pinned here by
 * RENDERING it, not by grepping the source: the spawn brief (task lane, both backends), the work
 * page (printed by `{"page":"work"}` and embedded in the resume brief), the note/enrich help pages,
 * and the agent doc handed to a delegated worker.
 */

const MARKER = '[progress-guide harness brief]';
const ZERO_EMBEDDING = new Array<number>(384).fill(0);

/** The three facts every one of those surfaces has to carry. */
const ROUTES = [
  '"page":"note"',
  'Answers tab',
  '"page":"question"',
  'Questions tab',
  'never get',
] as const;

/** A stub CLI, first on PATH, that writes down its argv and its stdin as JSON. */
function recordingCli(name: string): { dir: string; out: string } {
  const dir = mkdtempSync(join(tmpdir(), 'ph-answer-brief-bin-'));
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
  GUIDE_PROJECT_ROOT: process.env.GUIDE_PROJECT_ROOT,
};

afterEach(() => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  resetAgents();
  vi.restoreAllMocks();
});

/** Spawn one worker against a stub CLI and hand back both halves of its brief. */
async function spawn(
  profile: Profile,
  role: 'task' | 'triage',
  taskId: string,
): Promise<{ system?: string; stdin: string }> {
  const { dir, out } = recordingCli(profile.backend);
  process.env.PATH = `${dir}:${saved.PATH ?? ''}`;
  delete process.env.GUIDE_SPAWN_FILE;
  delete process.env.CLAUDE_CONFIG_DIR;
  process.env.GUIDE_ENGINE = 'mem';
  const ctx: HarnessContext = {
    askTool: 'board',
    assignments: {},
    guideCliBin: process.execPath,
    nodeBin: process.execPath,
    projectRoot: mkdtempSync(join(tmpdir(), 'ph-answer-brief-root-')),
  };
  await runWorker(ctx, { role, profile, model: 'm' }, { role, taskId });
  const seen = JSON.parse(readFileSync(out, 'utf8')) as { argv: string[]; stdin: string };
  const at = seen.argv.indexOf('--append-system-prompt');
  return { ...seen, system: at === -1 ? undefined : seen.argv[at + 1] };
}

describe('the brief a task worker is handed at start', () => {
  const claude: Profile = { name: 'claude:default', backend: 'claude', models: [] };
  const opencode: Profile = { name: 'oc', backend: 'opencode', models: [] };

  it('names both routes, both tabs and the enrich denial, on claude', async () => {
    const { system } = await spawn(claude, 'task', 'task:aaa111');
    for (const fact of ROUTES) expect(system).toContain(fact);
    expect(system).toContain('CONTEXT FOR AGENTS, NOT SOMETHING THE USER READS');
  }, slow(30_000));

  it('carries the same rule on stdin for a backend with no system prompt', async () => {
    const { system, stdin } = await spawn(opencode, 'task', 'task:bbb222');
    expect(stdin.startsWith(MARKER)).toBe(true);
    expect(system).toBeUndefined();
    for (const fact of ROUTES) expect(stdin).toContain(fact);
  }, slow(30_000));

  it('briefs the triage lane too — it answers users as well', async () => {
    const { system } = await spawn(claude, 'triage', 'task:ccc333');
    for (const fact of ROUTES) expect(system).toContain(fact);
  }, slow(30_000));
});

describe('the work page the brief embeds', () => {
  it('prints both routes with their tabs, and says enrich is not delivery', async () => {
    process.env.GUIDE_PROJECT_ROOT = mkdtempSync(join(tmpdir(), 'ph-answer-work-root-'));
    const { db } = await createMemDb();
    try {
      const task = await insertTask(
        db,
        {
          title: 'a task whose worker will answer the user',
          summary: 'answer routing is printed on the page',
          acs: ['the worker reads where an answer goes'],
          state: 'in_progress',
        },
        { embedding: ZERO_EMBEDDING },
      );
      const sid = shortId(task.id);
      const out: string[] = [];
      const log = vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
        out.push(args.map(a => String(a)).join(' '));
      });
      const code = await runStep(db, JSON.stringify({ page: 'work', task: sid }), ArgvKind.requests);
      log.mockRestore();
      expect(code).toBe(0);
      const text = out.join('\n');
      expect(text).toContain('"page":"note","ask":"<what they asked>","answer":"<the reply>"');
      expect(text).toContain('their Answers tab');
      expect(text).toContain(`"page":"question","task":"${sid}"`);
      expect(text).toContain('their Questions tab');
      expect(text).toContain('the user never reads it');
    } finally {
      await db.close();
    }
  }, slow(30_000));
});

describe('the help pages a worker reaches for when it has prose to write', () => {
  it('{"help":"note"} says an answered note is what the user reads', async () => {
    process.env.GUIDE_PROJECT_ROOT = mkdtempSync(join(tmpdir(), 'ph-answer-note-root-'));
    const { db } = await createMemDb();
    try {
      const out: string[] = [];
      const log = vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
        out.push(args.map(a => String(a)).join(' '));
      });
      await runStep(db, JSON.stringify({ help: 'note' }), ArgvKind.requests);
      log.mockRestore();
      const text = out.join('\n');
      expect(text).toContain('Answers tab');
      expect(text).toContain('{"page":"enrich"}');
      expect(text).toContain('an answer left there never arrives');
    } finally {
      await db.close();
    }
  }, slow(30_000));

  it('{"help":"enrich"} refuses the delivery reading outright', async () => {
    process.env.GUIDE_PROJECT_ROOT = mkdtempSync(join(tmpdir(), 'ph-answer-enrich-root-'));
    const { db } = await createMemDb();
    try {
      const out: string[] = [];
      const log = vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
        out.push(args.map(a => String(a)).join(' '));
      });
      await runStep(db, JSON.stringify({ help: 'enrich' }), ArgvKind.requests);
      log.mockRestore();
      const text = out.join('\n');
      expect(text).toContain('AGENT CONTEXT, NEVER DELIVERY TO THE USER');
      expect(text).toContain('their Answers tab');
      expect(text).toContain('their\nQuestions tab');
      expect(text).toContain('An answer left here is one they never receive');
    } finally {
      await db.close();
    }
  }, slow(30_000));
});

describe('the agent doc a delegated worker is spawned with', () => {
  it('carries the answers section beside its questions section', () => {
    const text = readFileSync(new URL('../agents/guide-worker.md', import.meta.url), 'utf8');
    expect(text).toContain('## Answers');
    expect(text).toContain('{"page":"note","ask":"<what they asked>","answer":"<your reply>"}');
    expect(text).toContain('lands on their Answers tab');
    expect(text).toContain('context for agents');
    expect(text).toContain('## Questions');
  });
});

/**
 * WHEN A WORKER DECIDES AND WHEN IT ASKS. A worker parked `qpbcaa3` as a question though it agreed
 * with the user's note and one option was plainly better (kd8xrs7f6we5ykucfdlb): the brief said
 * "Park decisions as questions." with no condition, and the note precedence line sent every
 * USER-note-vs-code conflict to the user. Both now keep the question for real preference calls.
 */
describe('the decide-or-ask rule', () => {
  const claude: Profile = { name: 'claude:default', backend: 'claude', models: [] };

  it('the task brief parks only preference calls and acts on an agreed USER note', async () => {
    const { system } = await spawn(claude, 'task', 'task:ddd444');
    expect(system).not.toContain('Park decisions as questions.');
    expect(system).toContain('Park decisions as questions ONLY for real preference calls');
    expect(system).toContain('USER note proposes change you agree with');
    expect(system).toContain('log [decision]');
  }, slow(30_000));

  it('the note precedence line acts on an agreed USER note instead of asking', async () => {
    process.env.GUIDE_PROJECT_ROOT = mkdtempSync(join(tmpdir(), 'ph-decide-show-root-'));
    const { db } = await createMemDb();
    try {
      const task = await insertTask(
        db,
        {
          title: 'a task with two notes',
          summary: 'precedence line prints',
          acs: ['the worker reads which note governs'],
          state: 'in_progress',
          dx_notes: 'first note\nsecond note',
        },
        { embedding: ZERO_EMBEDDING },
      );
      const out: string[] = [];
      const log = vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
        out.push(args.map(a => String(a)).join(' '));
      });
      await runStep(db, JSON.stringify({ page: 'show', task: shortId(task.id) }), ArgvKind.requests);
      log.mockRestore();
      const text = out.join('\n');
      expect(text).toContain('Precedence:');
      expect(text).toContain('change you agree with, even against code');
      expect(text).not.toContain('code, or ruling');
    } finally {
      await db.close();
    }
  }, slow(30_000));
});

/**
 * `summary` IS A SHORT TITLE (msg ibuhz1qi3gg43918u7ha): prose summaries became walls of bold text
 * on the board. Filing pages refuse them; the briefs say so first, so a filing lands right.
 */
describe('the short-title rule for "summary"', () => {
  const claude: Profile = { name: 'claude:default', backend: 'claude', models: [] };

  for (const role of ['task', 'triage'] as const) {
    it(`the ${role} brief states it`, async () => {
      const { system } = await spawn(claude, role, 'task:eee555');
      expect(system).toContain('TASK "summary" = SHORT TITLE: one line');
      expect(system).toContain('max 220 chars');
      expect(system).toContain('"ask" (task body)');
    }, slow(30_000));
  }

  for (const doc of ['guide-worker.md', 'guide-triage-worker.md']) {
    it(`${doc} states it`, () => {
      const text = readFileSync(new URL(`../agents/${doc}`, import.meta.url), 'utf8');
      expect(text).toContain('`"summary"` = SHORT TITLE: one line');
      expect(text).toContain('Long text goes in `"ask"` (task body)');
    });
  }
});
