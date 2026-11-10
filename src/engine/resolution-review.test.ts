import { execSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { RECIPE_PATH } from './isolation-recipe.ts';
import { type LaneTask, type ResolutionVerdict, runLanes, WeaveLane } from './lane-pool.ts';
import type { ReviewPlan } from './resolution-review.ts';
import { useTestTimeout } from './test-timeout.ts';

useTestTimeout();

const ID = '-c user.name=t -c user.email=t@t';
/** Git worktrees as lane spaces; `origin` blames the source lines the space's change rewrites. */
const GIT = {
  setup: `cd "$GUIDE_SOURCE" && { [ -d .git ] || { git init -q -b main && git add -A && git ${ID} commit -qm base; }; } && git worktree add -q --detach "$GUIDE_SPACE" main`,
  contribute: `cd "$GUIDE_SPACE" && git add -A && { git diff --cached --quiet || git ${ID} commit -qm lane; } && cd "$GUIDE_SOURCE" && git merge -q --ff-only "$(git -C "$GUIDE_SPACE" rev-parse HEAD)"`,
  conflict: 'cd "$GUIDE_SPACE" && git diff --name-only main',
  teardown: 'git -C "$GUIDE_SOURCE" worktree remove --force "$GUIDE_SPACE"',
  origin:
    'cd "$GUIDE_SPACE" && git diff -U0 main HEAD | awk \'/^--- a\\//{f=substr($0,7)} /^@@/{split(substr($2,2),a,","); n=(a[2]=="")?1:a[2]; if(n>0) print f, a[1], n}\' | while read f s n; do git blame -l -s -L "$s,+$n" main -- "$f" | cut -c1-40; done | sort -u | while read c; do git log -1 --format=%s "$c"; done',
};

const git = (cwd: string, cmd: string) => execSync(`git ${ID} ${cmd}`, { cwd, stdio: 'pipe' }).toString();

function repo(): string {
  const dir = mkdtempSync(join(tmpdir(), 'resolution-review-'));
  writeFileSync(join(dir, 'f.txt'), '1\n2\n3\n4\n5\n6\n');
  writeFileSync(join(dir, 'h.txt'), 'h\n');
  git(dir, 'init -q -b main');
  git(dir, 'add -A');
  git(dir, 'commit -qm base');
  mkdirSync(join(dir, '.guide'));
  writeFileSync(join(dir, RECIPE_PATH), JSON.stringify(GIT));
  return dir;
}

const setLine = (cwd: string, file: string, edit: (lines: string[]) => void) => {
  const lines = readFileSync(join(cwd, file), 'utf8').split('\n');
  edit(lines);
  writeFileSync(join(cwd, file), lines.join('\n'));
};

/**
 * tc (child of tp, covering tp's AC 1) rewrote line 2, tl line 5, tz only h.txt; all landed while
 * ti, rewriting lines 2-5, still ran. Its landing conflicts; the weaver merges every line.
 */
async function scenario(o: {
  tlRecheck?: string;
  tcCheck?: string;
  verdicts: (plan: ReviewPlan) => ResolutionVerdict[];
}) {
  const dir = repo();
  const tasks: LaneTask[] = [
    { id: 'tc', tags: ['c'], acs: ['line 2 says C'], parent: 'tp', covers: [{ ac: 1, text: 'parent line 2 holds' }], proofs: [{ ac: 1, ...(o.tcCheck !== '' && { check: o.tcCheck ?? 'grep -q C f.txt' }), files: ['f.txt'] }] },
    { id: 'tl', tags: ['l'], acs: ['line 5 says L', 'h.txt kept'], proofs: [{ ac: 1, check: 'grep -q L f.txt', files: ['f.txt'] }, { ac: 2, check: o.tlRecheck ?? 'test -f h.txt', files: ['h.txt'] }] },
    { id: 'tz', tags: ['z'], acs: ['h says z'], proofs: [{ ac: 1, check: 'grep -q z h.txt', files: ['h.txt'] }] },
    { id: 'ti', tags: ['i'], acs: ['lines 2-5 carry I'] },
  ];
  const reviews: { ids: string[]; plan: ReviewPlan }[] = [];
  const weaves: (string[] | undefined)[] = [];
  const reopened: string[] = [];
  const lost: { parent: string; child: string; acs: number[] }[] = [];
  const weaveLane = new WeaveLane();
  const spawn = async (t: LaneTask, cwd: string) => {
    if (t.id === 'tz') writeFileSync(join(cwd, 'h.txt'), 'z\n');
    else setLine(cwd, 'f.txt', l => {
      if (t.id === 'tc') l[1] = 'C';
      if (t.id === 'tl') l[4] = 'L';
      if (t.id === 'ti') for (const i of [1, 2, 3, 4]) l[i] = 'I';
    });
    git(cwd, `commit -qam ${t.id}`);
  };
  let landedAll!: () => void;
  const others = new Promise<void>(r => (landedAll = r));
  // ti's space is made first; tc, tl, tz then land one after another before ti hands back.
  const incoming = runLanes({
    projectDir: dir,
    wanted: 4,
    weaveLane,
    tasks: [tasks[3]],
    spawn: async (t, cwd) => { await others; await spawn(t, cwd); },
    weave: async req => {
      weaves.push(req.gaps);
      git(req.space, 'reset -q --hard main');
      setLine(req.space, 'f.txt', l => { l[1] = 'C I'; l[2] = 'I'; l[3] = 'I'; l[4] = 'L I'; });
      git(req.space, 'commit -qam ti-resolved');
    },
    reviewResolution: async req => {
      reviews.push({ ids: req.tasks.map(t => t.id), plan: req.plan });
      return o.verdicts(req.plan)[reviews.length - 1] ?? { accept: true };
    },
    onReopen: id => reopened.push(id),
    onCoverageLost: l => lost.push({ parent: l.parent, child: l.child, acs: l.acs.map(a => a.ac) }),
  });
  await new Promise(r => setTimeout(r, 300));
  for (const t of tasks.slice(0, 3)) await runLanes({ projectDir: dir, wanted: 4, weaveLane, tasks: [t], spawn });
  landedAll();
  const res = await incoming;
  const f = readFileSync(join(dir, 'f.txt'), 'utf8');
  return { res, reviews, weaves, reopened, lost, f };
}

const refs = (xs: { task: string; ac: number }[]) => xs.map(x => `${x.task}#${x.ac}`).sort();

describe('resolution re-validation with real commits', () => {
  it('involved = both landed tasks whose lines the resolution rewrites, the child, and the parent AC it covers; not the bystander', async () => {
    const r = await scenario({ verdicts: () => [] });
    expect(r.reviews).toHaveLength(1);
    expect([...r.reviews[0].ids].sort()).toEqual(['tc', 'ti', 'tl']);
    expect(r.reviews[0].plan.judge).toContainEqual({ task: 'tp', ac: 1, text: 'parent line 2 holds', via: 'tc' });
    expect(r.f).toBe('1\nC I\nI\nI\nL I\n6\n');
  });

  it('review splits: incoming and touched ACs judged, untouched AC kept on a green rerun', async () => {
    const { plan } = (await scenario({ verdicts: () => [] })).reviews[0];
    expect(refs(plan.judge)).toEqual(['tc#1', 'ti#1', 'tl#1', 'tp#1']);
    expect(refs(plan.rerun)).toEqual(['tl#2']);
    expect(plan.promoted).toEqual([]);
    expect(plan.blocked).toEqual([]);
  });

  it('a red rerun of an untouched proof is promoted to full judgment', async () => {
    const { plan } = (await scenario({ tlRecheck: 'test -f gone.txt', verdicts: () => [] })).reviews[0];
    expect(refs(plan.promoted)).toEqual(['tl#2']);
    expect(refs(plan.judge)).toContain('tl#2');
    expect(plan.rerun).toEqual([]);
  });

  it('a touched AC with no covering test blocks acceptance even when the reviewer accepts', async () => {
    const r = await scenario({ tcCheck: '', verdicts: () => [{ accept: true }, { accept: true }] });
    expect(refs(r.reviews[0].plan.blocked)).toEqual(['tc#1']);
    expect(r.weaves[1]?.join(' ')).toMatch(/AC 1 of tc .*no test covers it/);
    expect(r.f).toBe('1\nC\n3\n4\nL\n6\n');
    expect(r.weaves).toHaveLength(2);
    expect(r.res.find(x => x.id === 'ti')?.conflict).toBeTruthy();
  });

  it('a resolution breaking the child reopens it alone and drops the parent AC coverage', async () => {
    const r = await scenario({ verdicts: () => [{ accept: false, gaps: ['line 2 lost C'], incompatible: 'tc' }] });
    expect(r.reopened).toEqual(['tc']);
    expect(r.lost).toEqual([{ parent: 'tp', child: 'tc', acs: [1] }]);
    expect(refs(r.res.find(x => x.id === 'ti')?.uncovered ?? [])).toEqual(['tp#1']);
  });

  it('reject returns the resolution to the weaver with the gaps, then lands', async () => {
    const r = await scenario({ verdicts: () => [{ accept: false, gaps: ['keep line 5 L'] }, { accept: true }] });
    expect(r.weaves).toEqual([undefined, ['keep line 5 L']]);
    expect(r.reopened).toEqual([]);
    expect(r.f).toBe('1\nC I\nI\nI\nL I\n6\n');
  });
});
