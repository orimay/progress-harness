import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { createMemDb } from '../tracker/db/engine.ts';
import {
  addLaneQuestion,
  answerLaneQuestion,
  heldTaskIds,
  listLaneQuestions,
} from '../tracker/db/lane-questions.ts';
import { RECIPE_PATH } from './isolation-recipe.ts';
import { type LaneTask, runLanes } from './lane-pool.ts';
import { recordSetupCost } from './parallel-guard.ts';
import { useTestTimeout } from './test-timeout.ts';

useTestTimeout();

const PASSING = {
  setup:
    'mkdir -p "$GUIDE_SPACE" "$GUIDE_SPACE.base" && cp -R "$GUIDE_SOURCE/." "$GUIDE_SPACE" && cp -R "$GUIDE_SOURCE/." "$GUIDE_SPACE.base"',
  contribute:
    'cd "$GUIDE_SPACE" && for f in *; do if ! cmp -s "$f" "$GUIDE_SPACE.base/$f" && ! cmp -s "$GUIDE_SOURCE/$f" "$GUIDE_SPACE.base/$f"; then exit 1; fi; done; for f in *; do cmp -s "$f" "$GUIDE_SPACE.base/$f" || cp "$f" "$GUIDE_SOURCE/$f"; done',
  conflict:
    'cd "$GUIDE_SPACE" && for f in *; do if ! cmp -s "$f" "$GUIDE_SPACE.base/$f" && ! cmp -s "$GUIDE_SOURCE/$f" "$GUIDE_SPACE.base/$f"; then echo "$f"; fi; done',
  teardown: 'rm -rf "$GUIDE_SPACE" "$GUIDE_SPACE.base"',
};

function project(recipe?: unknown): string {
  const dir = mkdtempSync(join(tmpdir(), 'lane-pool-'));
  writeFileSync(join(dir, 'seed.txt'), 'seed\n');
  if (recipe !== undefined) {
    mkdirSync(join(dir, '.guide'), { recursive: true });
    writeFileSync(join(dir, RECIPE_PATH), JSON.stringify(recipe));
    recordSetupCost(dir, 1);
  }
  return dir;
}

/** Spawn that records every start/end and the folder each worker ran in. */
function recorder() {
  let live = 0;
  const log = {
    maxLive: 0,
    cwds: new Map<string, string>(),
    order: [] as string[],
    spaceHadSeed: new Map<string, boolean>(),
  };
  const spawn = async (task: LaneTask, cwd: string): Promise<void> => {
    live++;
    log.maxLive = Math.max(log.maxLive, live);
    log.cwds.set(task.id, cwd);
    log.spaceHadSeed.set(task.id, existsSync(join(cwd, 'seed.txt')));
    log.order.push(`start ${task.id}`);
    await new Promise(r => setTimeout(r, 50));
    log.order.push(`end ${task.id}`);
    live--;
  };
  return { log, spawn };
}

describe('runLanes', () => {
  it('passing recipe: two tasks on disjoint areas run at once, each in its own space', async () => {
    const dir = project(PASSING);
    const { log, spawn } = recorder();
    await runLanes({
      projectDir: dir,
      wanted: 2,
      tasks: [
        { id: 'a', tags: ['ui'] },
        { id: 'b', tags: ['db'] },
      ],
      spawn,
    });
    expect(log.maxLive).toBe(2);
    const a = log.cwds.get('a');
    const b = log.cwds.get('b');
    expect(a).not.toBe(dir);
    expect(b).not.toBe(dir);
    expect(a).not.toBe(b);
    expect(log.spaceHadSeed.get('a')).toBe(true);
    expect(log.spaceHadSeed.get('b')).toBe(true);
    expect(existsSync(a!)).toBe(false);
  });

  it('passing recipe: same-area pair runs one after the other', async () => {
    const { log, spawn } = recorder();
    await runLanes({
      projectDir: project(PASSING),
      wanted: 2,
      tasks: [
        { id: 'a', tags: ['ui', 'x'] },
        { id: 'b', tags: ['ui'] },
      ],
      spawn,
    });
    expect(log.maxLive).toBe(1);
    expect(log.order).toEqual(['start a', 'end a', 'start b', 'end b']);
  });

  it('untagged task runs beside any other', async () => {
    const { log, spawn } = recorder();
    await runLanes({
      projectDir: project(PASSING),
      wanted: 3,
      tasks: [
        { id: 'a', tags: [] },
        { id: 'b', tags: ['db'] },
      ],
      spawn,
    });
    expect(log.maxLive).toBe(2);
  });

  it('same-area task waits while a disjoint one still runs alongside', async () => {
    const { log, spawn } = recorder();
    await runLanes({
      projectDir: project(PASSING),
      wanted: 2,
      tasks: [
        { id: 'a', tags: ['ui'] },
        { id: 'b', tags: ['ui'] },
        { id: 'c', tags: ['db'] },
      ],
      spawn,
    });
    expect(log.maxLive).toBe(2);
    expect(log.order.indexOf('start b')).toBeGreaterThan(log.order.indexOf('end a'));
  });

  it('no recipe: one lane only, in the real tree', async () => {
    const dir = project();
    const { log, spawn } = recorder();
    await runLanes({
      projectDir: dir,
      wanted: 4,
      tasks: [
        { id: 'a', tags: ['ui'] },
        { id: 'b', tags: ['db'] },
      ],
      spawn,
    });
    expect(log.maxLive).toBe(1);
    expect(log.cwds.get('a')).toBe(dir);
    expect(log.cwds.get('b')).toBe(dir);
  });

  it('failing recipe: one lane only, in the real tree', async () => {
    const dir = project({ ...PASSING, contribute: 'true' });
    const { log, spawn } = recorder();
    await runLanes({
      projectDir: dir,
      wanted: 4,
      tasks: [
        { id: 'a', tags: ['ui'] },
        { id: 'b', tags: ['db'] },
      ],
      spawn,
    });
    expect(log.maxLive).toBe(1);
    expect(log.cwds.get('b')).toBe(dir);
  });
});

describe('runLanes contribute-back', () => {
  /** Spawn that writes `content` to `file` in its space, after waiting so both lanes overlap. */
  const writer =
    (edits: Record<string, [string, string]>, seen: Map<string, string[]>) =>
    async (task: LaneTask, cwd: string): Promise<void> => {
      const [file, content] = edits[task.id];
      const before = existsSync(join(cwd, file)) ? readFileSync(join(cwd, file), 'utf8') : '';
      seen.set(task.id, [...(seen.get(task.id) ?? []), before]);
      await new Promise(r => setTimeout(r, 50));
      writeFileSync(join(cwd, file), content);
    };

  it('two concurrent lanes on disjoint files both land in source', async () => {
    const dir = project(PASSING);
    writeFileSync(join(dir, 'a.txt'), 'a0\n');
    writeFileSync(join(dir, 'b.txt'), 'b0\n');
    const seen = new Map<string, string[]>();
    const res = await runLanes({
      projectDir: dir,
      wanted: 2,
      tasks: [
        { id: 'a', tags: ['ui'] },
        { id: 'b', tags: ['db'] },
      ],
      spawn: writer({ a: ['a.txt', 'a1\n'], b: ['b.txt', 'b1\n'] }, seen),
    });
    expect(readFileSync(join(dir, 'a.txt'), 'utf8')).toBe('a1\n');
    expect(readFileSync(join(dir, 'b.txt'), 'utf8')).toBe('b1\n');
    expect(res.map(r => r.conflict)).toEqual([undefined, undefined]);
    expect(seen.get('a')).toHaveLength(1);
    expect(seen.get('b')).toHaveLength(1);
  });

  it('overlapping pair: one lands, the other is requeued and reruns on the fresh source', async () => {
    const dir = project(PASSING);
    writeFileSync(join(dir, 'f.txt'), 'base\n');
    const seen = new Map<string, string[]>();
    const res = await runLanes({
      projectDir: dir,
      wanted: 2,
      tasks: [
        { id: 'a', tags: ['ui'] },
        { id: 'b', tags: ['db'] },
      ],
      spawn: writer({ a: ['f.txt', 'from a\n'], b: ['f.txt', 'from b\n'] }, seen),
    });
    const runs = [...seen.values()].map(v => v.length).sort();
    expect(runs).toEqual([1, 2]);
    const loser = seen.get('a')!.length === 2 ? 'a' : 'b';
    const winner = loser === 'a' ? 'b' : 'a';
    // Rerun started from the source holding the winner's change, untouched by the refused land.
    expect(seen.get(loser)).toEqual(['base\n', `from ${winner}\n`]);
    expect(readFileSync(join(dir, 'f.txt'), 'utf8')).toBe(`from ${loser}\n`);
    expect(res.find(r => r.id === loser)?.requeued).toBe(1);
    expect(res.every(r => r.conflict === undefined)).toBe(true);
  });

  it('conflict that persists: source keeps the winner, result names the conflict', async () => {
    const dir = project(PASSING);
    writeFileSync(join(dir, 'f.txt'), 'base\n');
    let n = 0;
    const res = await runLanes({
      projectDir: dir,
      wanted: 2,
      maxAttempts: 1,
      tasks: [
        { id: 'a', tags: ['ui'] },
        { id: 'b', tags: ['db'] },
      ],
      spawn: async (_t, cwd) => {
        const mine = `run ${n++}\n`;
        await new Promise(r => setTimeout(r, 50));
        writeFileSync(join(cwd, 'f.txt'), mine);
      },
    });
    const lost = res.filter(r => r.conflict !== undefined);
    expect(lost).toHaveLength(1);
    expect(lost[0].conflict).toContain('f.txt');
    expect(readFileSync(join(dir, 'f.txt'), 'utf8')).toMatch(/^run [01]\n$/);
    expect(readdirSync(dir).sort()).toEqual(['.guide', 'f.txt', 'seed.txt']);
  });

  it('recipe resolve step runs on conflict; success lands without a rerun', async () => {
    const dir = project({
      ...PASSING,
      resolve: 'cp "$GUIDE_SOURCE/f.txt" "$GUIDE_SPACE.base/f.txt"',
    });
    writeFileSync(join(dir, 'f.txt'), 'base\n');
    const seen = new Map<string, string[]>();
    const res = await runLanes({
      projectDir: dir,
      wanted: 2,
      tasks: [
        { id: 'a', tags: ['ui'] },
        { id: 'b', tags: ['db'] },
      ],
      spawn: writer({ a: ['f.txt', 'from a\n'], b: ['f.txt', 'from b\n'] }, seen),
    });
    expect([...seen.values()].map(v => v.length)).toEqual([1, 1]);
    expect(res.every(r => r.conflict === undefined && !r.requeued)).toBe(true);
    expect(readFileSync(join(dir, 'f.txt'), 'utf8')).toMatch(/^from [ab]\n$/);
  });
});

describe('runLanes weave lane', () => {
  /** The test recipe lands edits to files the source already holds. */
  const withFiles = (dir: string) => {
    for (const f of ['a.txt', 'b.txt']) writeFileSync(join(dir, f), 'orig\n');
    return dir;
  };
  /** Spawn writing `file` in its space after `ms`; records what `seed.txt` held at start and end. */
  const editor =
    (plan: Record<string, { file: string; ms: number }>, seeds: Map<string, string[]>) =>
    async (task: LaneTask, cwd: string): Promise<void> => {
      const before = readFileSync(join(cwd, 'seed.txt'), 'utf8');
      await new Promise(r => setTimeout(r, plan[task.id].ms));
      writeFileSync(join(cwd, plan[task.id].file), `${task.id}\n`);
      seeds.set(task.id, [before, readFileSync(join(cwd, 'seed.txt'), 'utf8')]);
    };

  it('two concurrent lanes land serially through the weave lane, each after its validation', async () => {
    const dir = withFiles(project(PASSING));
    const events: string[] = [];
    let weaving = 0;
    let maxWeaving = 0;
    const results = await runLanes({
      projectDir: dir,
      wanted: 2,
      tasks: [
        { id: 'a', tags: ['ui'] },
        { id: 'b', tags: ['db'] },
      ],
      spawn: editor({ a: { file: 'a.txt', ms: 40 }, b: { file: 'b.txt', ms: 40 } }, new Map()),
      validate: async () => true,
      onEvent: e => {
        events.push(`${e.lane} ${e.phase} ${e.id}`);
        if (e.lane === 'weave')
          maxWeaving = Math.max(maxWeaving, (weaving += e.phase === 'start' ? 1 : -1));
      },
    });
    expect(maxWeaving).toBe(1);
    for (const id of ['a', 'b']) {
      expect(events.indexOf(`weave start ${id}`)).toBeGreaterThan(
        events.indexOf(`validate end ${id}`),
      );
      expect(events.indexOf(`validate start ${id}`)).toBeGreaterThan(
        events.indexOf(`task end ${id}`),
      );
    }
    expect(events.filter(e => e.startsWith('task start')).length).toBe(2);
    expect(events.indexOf('task start b')).toBeLessThan(events.indexOf('task end a'));
    expect(readFileSync(join(dir, 'a.txt'), 'utf8')).toBe('a\n');
    expect(readFileSync(join(dir, 'b.txt'), 'utf8')).toBe('b\n');
    expect(results.every(r => r.approved === true && !r.conflict)).toBe(true);
  });

  it('clean landing keeps the approval and asks the validate lane nothing more', async () => {
    const calls: string[] = [];
    const results = await runLanes({
      projectDir: withFiles(project(PASSING)),
      wanted: 2,
      tasks: [
        { id: 'a', tags: ['ui'] },
        { id: 'b', tags: ['db'] },
      ],
      spawn: editor({ a: { file: 'a.txt', ms: 10 }, b: { file: 'b.txt', ms: 10 } }, new Map()),
      validate: async t => (calls.push(t.id), true),
    });
    expect(calls.sort()).toEqual(['a', 'b']);
    expect(results.map(r => [r.id, r.approved, r.validations]).sort()).toEqual([
      ['a', true, 1],
      ['b', true, 1],
    ]);
  });

  it('rejected change never reaches the weave lane', async () => {
    const dir = withFiles(project(PASSING));
    const events: string[] = [];
    const [r] = await runLanes({
      projectDir: dir,
      wanted: 2,
      tasks: [{ id: 'a', tags: ['ui'] }],
      spawn: editor({ a: { file: 'a.txt', ms: 5 } }, new Map()),
      validate: async () => false,
      onEvent: e => events.push(e.lane),
    });
    expect(r.approved).toBe(false);
    expect(events).not.toContain('weave');
    expect(readFileSync(join(dir, 'a.txt'), 'utf8')).toBe('orig\n');
  });

  it('rejected lane edit is kept for the next run of its task, then lands', async () => {
    const dir = withFiles(project(PASSING));
    const seen: string[] = [];
    const spawn = async (task: LaneTask, cwd: string) => {
      const f = join(cwd, 'a.txt');
      seen.push(readFileSync(f, 'utf8'));
      if (seen.length === 1) writeFileSync(f, 'a\n');
    };
    const tasks = [{ id: 'a', tags: ['ui'] }];
    await runLanes({ projectDir: dir, wanted: 2, tasks, spawn, validate: async () => false });
    const [r] = await runLanes({ projectDir: dir, wanted: 2, tasks, spawn, validate: async () => true });
    expect(seen).toEqual(['orig\n', 'a\n']);
    expect(r.approved).toBe(true);
    expect(readFileSync(join(dir, 'a.txt'), 'utf8')).toBe('a\n');
  });

  it('a kept rejected space is not taken by another task', async () => {
    const dir = withFiles(project(PASSING));
    const seen: string[] = [];
    const spawn = async (task: LaneTask, cwd: string) => {
      seen.push(readFileSync(join(cwd, 'a.txt'), 'utf8'));
      if (task.id === 'a') writeFileSync(join(cwd, 'a.txt'), 'a\n');
    };
    await runLanes({ projectDir: dir, wanted: 2, tasks: [{ id: 'a', tags: ['ui'] }], spawn, validate: async () => false });
    await runLanes({ projectDir: dir, wanted: 2, tasks: [{ id: 'b', tags: ['ui'] }], spawn, validate: async () => true });
    expect(seen).toEqual(['orig\n', 'orig\n']);
  });

  it('a landing does not touch a lane space whose worker is mid-edit', async () => {
    const dir = withFiles(project(PASSING));
    const seeds = new Map<string, string[]>();
    const events: string[] = [];
    await runLanes({
      projectDir: dir,
      wanted: 2,
      tasks: [
        { id: 'a', tags: ['ui'] },
        { id: 'b', tags: ['db'] },
      ],
      spawn: editor({ a: { file: 'seed.txt', ms: 5 }, b: { file: 'b.txt', ms: 150 } }, seeds),
      validate: async () => true,
      onEvent: e => events.push(`${e.lane} ${e.phase} ${e.id}`),
    });
    expect(events.indexOf('weave end a')).toBeLessThan(events.indexOf('task end b'));
    expect(readFileSync(join(dir, 'seed.txt'), 'utf8')).toBe('a\n');
    expect(seeds.get('b')).toEqual(['seed\n', 'seed\n']);
  });

  for (const [name, recipe] of [
    ['no recipe', undefined],
    ['failing recipe', { ...PASSING, contribute: 'true' }],
  ] as const) {
    it(`${name}: one task lane and no weave lane`, async () => {
      const lanes: string[] = [];
      let live = 0;
      let maxLive = 0;
      await runLanes({
        projectDir: project(recipe),
        wanted: 4,
        tasks: [
          { id: 'a', tags: ['ui'] },
          { id: 'b', tags: ['db'] },
        ],
        spawn: async () => {
          maxLive = Math.max(maxLive, ++live);
          await new Promise(r => setTimeout(r, 20));
          live--;
        },
        validate: async () => true,
        onEvent: e => lanes.push(e.lane),
      });
      expect(maxLive).toBe(1);
      expect(lanes).toContain('task');
      expect(lanes).not.toContain('weave');
    });
  }
});

describe('runLanes weaver resolves conflicts', () => {
  const pair = (): LaneTask[] => [
    { id: 'a', tags: ['ui'], acs: ['f.txt says a'] },
    { id: 'b', tags: ['db'], acs: ['f.txt says b'] },
  ];
  const writeF = async (task: LaneTask, cwd: string) => {
    await new Promise(r => setTimeout(r, 40));
    writeFileSync(join(cwd, 'f.txt'), `${task.id}\n`);
  };
  const setup = () => {
    const dir = project({ ...PASSING });
    writeFileSync(join(dir, 'f.txt'), 'base\n');
    return dir;
  };
  /** Weaver step: takes the source's current f.txt as the space's base so the recipe can land. */
  const baseSync = (dir: string) => async (c: { space: string }) => {
    writeFileSync(`${c.space}.base/f.txt`, readFileSync(join(dir, 'f.txt'), 'utf8'));
  };

  it('one review names both tasks and their ACs; accept lands, tree intact, parallel on, nobody reopened', async () => {
    const dir = setup();
    const reviews: { ids: string[]; acs: string[] }[] = [];
    const runs: string[] = [];
    let live = 0;
    let maxLive = 0;
    const res = await runLanes({
      projectDir: dir,
      wanted: 2,
      tasks: pair(),
      spawn: async (t, cwd) => {
        runs.push(t.id);
        maxLive = Math.max(maxLive, ++live);
        await writeF(t, cwd);
        live--;
      },
      validate: async () => true,
      weave: async c => {
        await baseSync(dir)(c);
        writeFileSync(join(c.space, 'f.txt'), 'a\nb\n');
      },
      reviewResolution: async r => {
        reviews.push({
          ids: r.tasks.map(t => t.id).sort(),
          acs: r.tasks.flatMap(t => t.acs ?? []).sort(),
        });
        return { accept: true };
      },
    });
    expect(reviews).toEqual([{ ids: ['a', 'b'], acs: ['f.txt says a', 'f.txt says b'] }]);
    expect(runs.sort()).toEqual(['a', 'b']);
    expect(maxLive).toBe(2);
    expect(readFileSync(join(dir, 'f.txt'), 'utf8')).toBe('a\nb\n');
    expect(readdirSync(dir).sort()).toEqual(['.guide', 'f.txt', 'seed.txt']);
    expect(res.every(r => r.approved === true && !r.conflict && !r.reopened && !r.requeued)).toBe(
      true,
    );
    expect(res.find(r => r.resolution)?.resolution?.involved.sort()).toEqual(['a', 'b']);
  });

  it('rejected resolution goes back to the weaver with the gaps, then lands', async () => {
    const dir = setup();
    const weaves: (string[] | undefined)[] = [];
    let n = 0;
    const res = await runLanes({
      projectDir: dir,
      wanted: 2,
      tasks: pair(),
      spawn: writeF,
      weave: async c => {
        weaves.push(c.gaps);
        await baseSync(dir)(c);
        writeFileSync(join(c.space, 'f.txt'), 'a\nb\n');
      },
      reviewResolution: async () =>
        n++ === 0 ? { accept: false, gaps: ['b lost its line'] } : { accept: true },
    });
    expect(weaves).toEqual([undefined, ['b lost its line']]);
    expect(readFileSync(join(dir, 'f.txt'), 'utf8')).toBe('a\nb\n');
    expect(res.every(r => !r.reopened && !r.conflict)).toBe(true);
  });

  it('rejection marking one task incompatible reopens that task only', async () => {
    const dir = setup();
    const res = await runLanes({
      projectDir: dir,
      wanted: 2,
      tasks: pair(),
      spawn: writeF,
      weave: baseSync(dir),
      reviewResolution: async r => ({
        accept: false,
        gaps: ['cannot coexist'],
        incompatible: r.tasks[r.tasks.length - 1].id,
      }),
    });
    const reopened = res.filter(r => r.reopened).map(r => r.id);
    expect(reopened).toHaveLength(1);
    expect(res.filter(r => !r.reopened).every(r => r.approved !== false)).toBe(true);
    expect(readdirSync(dir).sort()).toEqual(['.guide', 'f.txt', 'seed.txt']);
  });
});

describe('runLanes questions link 0..N tasks', () => {
  it('question with zero linked tasks is stored and listed', async () => {
    const { db } = await createMemDb();
    await addLaneQuestion(db, { ask: 'which style?', tasks: [] });
    expect((await listLaneQuestions(db)).map(q => ({ ask: q.ask, tasks: q.tasks }))).toEqual([
      { ask: 'which style?', tasks: [] },
    ]);
    expect(await heldTaskIds(db)).toEqual([]);
  });

  const threeWay = async () => {
    const dir = project({ ...PASSING });
    writeFileSync(join(dir, 'f.txt'), 'base\n');
    const { db: book } = await createMemDb();
    const tasks: LaneTask[] = [
      { id: 'a', tags: ['ui'] },
      { id: 'b', tags: ['db'] },
      { id: 'c', tags: ['api'] },
      { id: 'd', tags: ['docs'] },
    ];
    const res = await runLanes({
      projectDir: dir,
      wanted: 4,
      tasks,
      questions: book,
      spawn: async (t, cwd) => {
        // d lands after the question is out: proves the hold does not stop other landings.
        await new Promise(r => setTimeout(r, t.id === 'd' ? 600 : 40));
        writeFileSync(join(cwd, t.id === 'd' ? 'seed.txt' : 'f.txt'), `${t.id}\n`);
      },
      weave: async c => {
        writeFileSync(`${c.space}.base/f.txt`, readFileSync(join(dir, 'f.txt'), 'utf8'));
        writeFileSync(
          join(c.space, 'f.txt'),
          `${c.tasks
            .map(t => t.id)
            .sort()
            .join('\n')}\n`,
        );
      },
      reviewResolution: async r =>
        r.tasks.length >= 3 ? { accept: false, ask: 'whose f.txt wins?' } : { accept: true },
    });
    return { dir, book, res };
  };

  it('three-way conflict yields exactly one question linked to all three', async () => {
    const { book } = await threeWay();
    const list = await listLaneQuestions(book);
    expect(list).toHaveLength(1);
    const q = list[0];
    expect(q.ask).toBe('whose f.txt wins?');
    expect([...q.tasks].sort()).toEqual(['a', 'b', 'c']);
  });

  it('three-way conflict holds those three only', async () => {
    const { dir, res } = await threeWay();
    expect(
      res
        .filter(r => r.held)
        .map(r => r.id)
        .sort(),
    ).toEqual(['a', 'b', 'c']);
    expect(res.find(r => r.id === 'd')?.held).toBeFalsy();
    expect(readFileSync(join(dir, 'f.txt'), 'utf8')).not.toContain('c');
  });

  it('three-way conflict: the tracker holds exactly those three until answered', async () => {
    const { book } = await threeWay();
    expect((await heldTaskIds(book)).sort()).toEqual(['a', 'b', 'c']);
    const [q] = await listLaneQuestions(book);
    await answerLaneQuestion(book, q.id, 'b wins');
    expect(await heldTaskIds(book)).toEqual([]);
    expect((await listLaneQuestions(book))[0].answer).toBe('b wins');
  });

  it('three-way conflict: an unrelated lane change still lands', async () => {
    const { dir } = await threeWay();
    expect(readFileSync(join(dir, 'seed.txt'), 'utf8')).toBe('d\n');
  });
});
