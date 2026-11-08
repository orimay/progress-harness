// oxlint-disable typescript/require-await -- see below
// A test double that stands in for an async port is `async` because the PORT is — `spawn`,
// `judge`, `taskState`, `query` all return promises — not because it has anything to await. The
// rule reads the body and cannot see the contract; a forgotten await is still caught by
// `no-floating-promises`, which stays on.
import { execFileSync, spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  clearCheckspace,
  fileListFallback,
  isolationMisfire,
  learnRealTree,
  learntRealTree,
  needsRealTree,
  queueSlowCheck,
  runCheckSomewhere,
  trackedFiles,
  type ToolSpawn,
  useRecipes,
  useToolSpawn,
  warmInBackground,
} from './checkspace.ts';
import { SEED } from './recipes/seed.ts';
import { slow } from '../test-scale.ts';

// No leftover cap from the shell may shorten a sync under test.
delete process.env.GUIDE_FIRST_SYNC_BUDGET_MS;

// Fake tools only: a browser driver and a generated folder the copy must build for itself.
beforeEach(() =>
  useRecipes({
    ...SEED,
    realTree: [...SEED.realTree, { re: String.raw`\bbrowsebot\b`, why: 'it drives browser' }],
    neverCopied: [...SEED.neverCopied, '.fakegen'],
    generated: [{ folder: '.fakegen', cmd: ['fakegen', 'prepare'], binDir: 'node_modules/.bin' }],
  }),
);
afterEach(() => useRecipes(SEED));

const made: string[] = [];
function tree(): string {
  const root = mkdtempSync(join(tmpdir(), 'checkspace-'));
  made.push(root);
  mkdirSync(join(root, 'src'), { recursive: true });
  mkdirSync(join(root, 'node_modules', 'left-pad'), { recursive: true });
  writeFileSync(join(root, 'src', 'a.txt'), 'original\n');
  writeFileSync(join(root, 'node_modules', 'left-pad', 'index.js'), 'module.exports = 1;\n');
  return root;
}
afterEach(() => {
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('needsRealTree', () => {
  it('keeps everything that reaches outside the tree in the tree', () => {
    expect(needsRealTree('docker compose up -d && npm test')).toContain('containers');
    expect(needsRealTree('psql -c "select 1"')).toContain('database');
    expect(needsRealTree('curl http://localhost:3000/health')).toContain('port');
    expect(needsRealTree('npx browsebot test')).toContain('browser');
  });

  it('lets an ordinary check run in a copy', () => {
    expect(needsRealTree('npm test -- src/tracker')).toBeNull();
    expect(needsRealTree('npx tsc --noEmit')).toBeNull();
    expect(needsRealTree('grep -rn foo src')).toBeNull();
  });
});

describe('isolationMisfire', () => {
  it('names the failures that mean the COPY was wrong, not the code', () => {
    expect(isolationMisfire('Error: listen EADDRINUSE: address already in use :::3000')).toContain(
      'port',
    );
    expect(isolationMisfire('Cannot connect to the Docker daemon at unix:///var/run')).toContain(
      'docker',
    );
  });

  it('says nothing about an ordinary red', () => {
    expect(isolationMisfire('FAIL src/a.test.ts\n  expected 1 to be 2')).toBeNull();
  });
});

describe('what the copy is made of', () => {
  it('never copies the folders that define no work', () => {
    const args = fileListFallback().join(' ');
    for (const name of ['node_modules', ...SEED.repoMarkers, '.guide', 'dist', 'target'])
      expect(args).toContain(name);
  });

  it('reads the tree from its VCS, and leaves the tracker out of it', () => {
    const root = tree();
    execFileSync(SEED.vcs.name, ['init', '-q'], { cwd: root });
    mkdirSync(join(root, '.guide'), { recursive: true });
    writeFileSync(join(root, '.guide', 'db.sqlite'), 'x');
    execFileSync(SEED.vcs.name, ['add', '-A', '-f'], { cwd: root });
    const files = trackedFiles(root);
    expect(files).toContain('src/a.txt');
    expect(files?.some(f => f.startsWith('.guide/'))).toBe(false);
  });
  // A file the worker just wrote and never added is part of the tree it is checking. The VCS alone is
  // asked (user ruling, 2026-09-28: the harness leans on no tool another machine may not have).
  it('lists a file nobody has added yet, and leaves out what is ignored', () => {
    const root = tree();
    execFileSync(SEED.vcs.name, ['init', '-q'], { cwd: root });
    writeFileSync(join(root, '.gitignore'), 'out/\n');
    mkdirSync(join(root, 'out'), { recursive: true });
    writeFileSync(join(root, 'out', 'bundle.js'), 'x');
    writeFileSync(join(root, 'src', 'new.test.ts'), 'x');
    const files = trackedFiles(root);
    expect(files).toContain('src/new.test.ts');
    expect(files?.some(f => f.startsWith('out/'))).toBe(false);
  });
});

describe('runCheckSomewhere', () => {
  it('runs an ordinary check in a copy, where an edit to the real tree cannot reach it', () => {
    const root = tree();
    const run = runCheckSomewhere('cat src/a.txt', root);
    expect(run.place).toBe('copy');
    expect(run.ok).toBe(true);
    expect(run.output).toBe('original');
    expect(run.cwd).not.toBe(root);
    // The copy is a copy, not a view: writing in the real tree does not move it.
    writeFileSync(join(root, 'src', 'a.txt'), 'edited mid-check\n');
    expect(readFileSync(join(run.cwd, 'src', 'a.txt'), 'utf8')).toBe('original\n');
  });

  it('links node_modules rather than copying it — a copied pnpm farm resolves nothing', () => {
    const root = tree();
    const run = runCheckSomewhere('node -e "require(\'left-pad\')" && echo linked', root);
    expect(run.place).toBe('copy');
    expect(run.output).toContain('linked');
  });

  it('links a package’s node_modules however deep the workspace puts it', () => {
    // The search used to stop at `-maxdepth 4`, so a client app's node_modules —
    // five down, and the package whose suites the copy exists to run — was never linked
    // (task 8478l00j0c2c7snz7xxh). This package sits at the same depth.
    const root = tree();
    const pkg = join(root, 'apps', 'web', 'app', 'deep');
    mkdirSync(join(pkg, 'node_modules', 'right-pad'), { recursive: true });
    writeFileSync(join(pkg, 'index.js'), 'require("right-pad");\n');
    writeFileSync(join(pkg, 'node_modules', 'right-pad', 'index.js'), 'module.exports = 2;\n');
    const run = runCheckSomewhere('node apps/web/app/deep/index.js && echo linked', root);
    expect(run.place).toBe('copy');
    expect(run.output).toContain('linked');
  });

  it('tells a file walker in the copy that the tree stops there, not two folders up', () => {
    // The copy lives under `.guide/`, whose `.gitignore` is `*`. A tool that reads ancestor
    // ignore files — Tailwind's source scanner, eslint, ripgrep — would find every file in the
    // copy ignored and walk an empty tree; an empty repo marker is where they stop climbing.
    const root = tree();
    const run = runCheckSomewhere('cat src/a.txt', root);
    expect(run.place).toBe('copy');
    expect(existsSync(join(run.cwd, SEED.repoMarkers[0]))).toBe(true);
  });

  it('runs a check that reaches outside in the real tree, and says why', () => {
    const root = tree();
    // `:` is the shell's no-op, so the words are READ by the classifier and docker is never run.
    // The routing decision is made from the command TEXT (`checkspace.ts`), and running the real
    // binary only made this test hang for 30 s on a machine whose docker daemon is not up — a
    // machine this project has no business needing. Measured 2026-09-21.
    const run = runCheckSomewhere(': docker ps; cat src/a.txt', root);
    expect(run.place).toBe('real');
    // The path as the SHELL sees it, which on macOS is the resolved `/private/var/…` spelling of
    // the `/var/…` tmpdir handed in. Both name one directory; the echo has to match what a worker's
    // own `pwd` would print, or it reads as a check that ran somewhere else.
    expect(run.cwd).toBe(realpathSync(root));
    expect(run.why).toContain('containers');
  });

  it('a copy run that failed BECAUSE it was a copy is re-run in the tree and remembered', () => {
    const root = tree();
    // Fails in the copy the way a bound port fails, passes in the real tree.
    // `.guide/` is never copied, so this stands in for the resource that only exists for real.
    const cmd = 'test -f .guide/only-here.txt || { echo "listen EADDRINUSE" >&2; exit 1; }';
    mkdirSync(join(root, '.guide'), { recursive: true });
    writeFileSync(join(root, '.guide', 'only-here.txt'), 'in the tree\n');
    const run = runCheckSomewhere(cmd, root);
    expect(run.place).toBe('real');
    expect(run.why).toContain('port');
    expect(run.ok).toBe(true);
    expect(learntRealTree(root, cmd)).toBe(true);
    // And it is not tried in a copy a second time.
    expect(runCheckSomewhere(cmd, root).why).toContain('needed it before');
  });

  it('keeps the copy between runs — it is synced, not made and thrown away', () => {
    const root = tree();
    const first = runCheckSomewhere('cat src/a.txt', root);
    writeFileSync(join(root, 'src', 'a.txt'), 'second\n');
    const second = runCheckSomewhere('cat src/a.txt', root);
    expect(second.cwd).toBe(first.cwd);
    expect(second.output).toBe('second');
  });

  it('drops a file deleted from a VCS tree on the next sync, keeping its links and boundary', () => {
    // A copy synced from the VCS file list kept every file ever deleted from the tree, so a check
    // ran a test file that no longer existed and failed on it (stale-host.test.ts, 2026-10-02).
    const root = tree();
    execFileSync(SEED.vcs.name, ['init', '-q'], { cwd: root });
    writeFileSync(join(root, '.gitignore'), 'node_modules/\n');
    mkdirSync(join(root, 'src', 'gone'), { recursive: true });
    writeFileSync(join(root, 'src', 'gone', 'old.test.ts'), 'x');
    writeFileSync(join(root, 'src', 'old.ts'), 'x');
    const first = runCheckSomewhere('cat src/a.txt', root);
    expect(existsSync(join(first.cwd, 'src', 'old.ts'))).toBe(true);
    rmSync(join(root, 'src', 'old.ts'));
    rmSync(join(root, 'src', 'gone'), { recursive: true });
    const second = runCheckSomewhere('ls -A src && node -e "require(\'left-pad\')"', root);
    expect(second.cwd).toBe(first.cwd);
    expect(second.ok).toBe(true);
    expect(second.output).toBe('a.txt');
    expect(existsSync(join(second.cwd, SEED.repoMarkers[0]))).toBe(true);
  });

  // A workspace can hold packages its own VCS ignores: a symlink to a package that lives outside the
  // tree, or a nested repo with its own repo marker. The VCS lists neither, so the copy had neither, and a
  // tsconfig reference to one failed with ENOENT before a single test ran (task jjvuba4wvd6gzwl09c9g).
  function treeWithUnownedPackages(): { outside: string; root: string } {
    const root = tree();
    const outside = mkdtempSync(join(tmpdir(), 'checkspace-outside-'));
    made.push(outside);
    writeFileSync(join(outside, 'tsconfig.json'), '{"linked":true}\n');
    execFileSync(SEED.vcs.name, ['init', '-q'], { cwd: root });
    writeFileSync(join(root, '.gitignore'), 'node_modules/\npackages/**\n');
    mkdirSync(join(root, 'packages', 'nested', SEED.repoMarkers[0]), { recursive: true });
    writeFileSync(join(root, 'packages', 'nested', 'tsconfig.json'), '{"nested":true}\n');
    symlinkSync(outside, join(root, 'packages', 'linked'));
    return { outside, root };
  }

  it('links an ignored package that lives outside the tree, and an ignored nested repo', () => {
    const { root } = treeWithUnownedPackages();
    const run = runCheckSomewhere(
      'cat packages/linked/tsconfig.json packages/nested/tsconfig.json',
      root,
    );
    expect(run.place).toBe('copy');
    expect(run.ok).toBe(true);
    expect(run.output).toBe('{"linked":true}\n{"nested":true}');
  });

  it('keeps those links through the next sync, and never writes through them', () => {
    const { outside, root } = treeWithUnownedPackages();
    const first = runCheckSomewhere('true', root);
    const second = runCheckSomewhere('cat packages/nested/tsconfig.json', root);
    expect(second.cwd).toBe(first.cwd);
    expect(second.output).toBe('{"nested":true}');
    // Nothing of the copy's own (its repo-marker stamp, a `node_modules` link) lands in a linked package.
    expect(existsSync(join(outside, SEED.repoMarkers[0]))).toBe(false);
    expect(existsSync(join(outside, 'node_modules'))).toBe(false);
  });

  // `.fakegen` is generated and ignored, and the app's tsconfig extends it. Copying it does not work:
  // Fakegen writes import paths relative to it that climb out of the tree, so from inside the deeper
  // copy they land in the wrong folder. The copy generates its own with the app's `fakegen prepare`.
  function treeWithNuxtApp(prepare = 'mkdir -p .fakegen && pwd -P > .fakegen/where'): string {
    const root = tree();
    const app = join(root, 'apps', 'web');
    execFileSync(SEED.vcs.name, ['init', '-q'], { cwd: root });
    writeFileSync(join(root, '.gitignore'), 'node_modules/\n.fakegen\n');
    mkdirSync(join(app, '.fakegen'), { recursive: true });
    writeFileSync(join(app, '.fakegen', 'where'), 'the real tree\n');
    writeFileSync(join(app, 'package.json'), '{}\n');
    mkdirSync(join(app, 'node_modules', '.bin'), { recursive: true });
    const bin = join(app, 'node_modules', '.bin', 'fakegen');
    writeFileSync(
      bin,
      `#!/bin/sh\necho prepared >> ${JSON.stringify(join(root, 'prepared.log'))}\n${prepare}\n`,
    );
    execFileSync('chmod', ['+x', bin]);
    return root;
  }
  const preparedCount = (root: string): number =>
    existsSync(join(root, 'prepared.log'))
      ? readFileSync(join(root, 'prepared.log'), 'utf8').trim().split('\n').length
      : 0;

  it('generates `.fakegen` in the copy for the copy, and leaves the real one alone', () => {
    const root = treeWithNuxtApp();
    const run = runCheckSomewhere('cat apps/web/.fakegen/where', root);
    expect(run.place).toBe('copy');
    expect(run.output).toBe(join(run.cwd, 'apps', 'web'));
    expect(readFileSync(join(root, 'apps', 'web', '.fakegen', 'where'), 'utf8')).toBe(
      'the real tree\n',
    );
  });

  it('keeps the generated `.fakegen` between syncs, and regenerates it when the real one moves', () => {
    const root = treeWithNuxtApp();
    runCheckSomewhere('true', root);
    const second = runCheckSomewhere('cat apps/web/.fakegen/where', root);
    expect(second.output).toBe(join(second.cwd, 'apps', 'web'));
    expect(preparedCount(root)).toBe(1);
    const later = new Date(Date.now() + 60_000);
    writeFileSync(join(root, 'apps', 'web', '.fakegen', 'where'), 'regenerated\n');
    utimesSync(join(root, 'apps', 'web', '.fakegen', 'where'), later, later);
    runCheckSomewhere('true', root);
    expect(preparedCount(root)).toBe(2);
  });

  it('runs in the real tree when the copy cannot generate its `.fakegen`', () => {
    const root = treeWithNuxtApp('exit 1');
    const run = runCheckSomewhere('cat apps/web/.fakegen/where', root);
    expect(run.place).toBe('real');
    expect(run.output).toBe('the real tree');
  });

  // Fake slow tool: stands in for 600s of sync or generator work, cut short only when a deadline
  // below that is handed to it. Otherwise it really runs, so the copy is real.
  const slowTool: ToolSpawn = (cmd, args, opts) =>
    typeof opts.timeout === 'number' && opts.timeout < 600_000
      ? ({ pid: 1, output: [], stdout: '', stderr: '', status: null, signal: 'SIGTERM',
          error: Object.assign(new Error('t'), { code: 'ETIMEDOUT' }) } as ReturnType<ToolSpawn>)
      : spawnSync(cmd, args, opts);
  afterEach(() => useToolSpawn(undefined));

  it('a warm sync and a generator running past their old caps still give a copy run', () => {
    const root = treeWithNuxtApp();
    runCheckSomewhere('true', root);
    useToolSpawn(slowTool);
    const later = new Date(Date.now() + 60_000);
    utimesSync(join(root, 'apps', 'web', '.fakegen', 'where'), later, later);
    const run = runCheckSomewhere('cat apps/web/.fakegen/where', root);
    expect(run.place).toBe('copy');
    expect(preparedCount(root)).toBe(2);
  });

  it('a pinned snapshot whose sync runs past the old 300s cap is still queued', async () => {
    const root = treeWithNuxtApp();
    useToolSpawn(slowTool);
    // `sleep 1` holds the detached runner open past queueing, so cleanup would race it every time.
    const result = queueSlowCheck(root, 'sleep 1', 'src');
    expect(result).not.toBeNull();
    // The detached runner writes into `pinned/` until it drops `.running`; cleanup must not race it.
    const running = result!.replace(/\.result\.json$/, '.running');
    expect(existsSync(running)).toBe(true);
    while (existsSync(running)) await new Promise(done => setTimeout(done, 50));
    expect(JSON.parse(readFileSync(result!, 'utf8')).exitCode).toBe(0);
    const pinned = join(result!, '..');
    rmSync(pinned, { recursive: true });
    expect(existsSync(pinned)).toBe(false);
  }, slow(120_000));

  it('leaves `.guide/` ignored from the inside, in a root that had no tracker', () => {
    // The hole this closes: `tree()` builds a root with no `.guide/`, and the copy pool creates
    // one on the way to `checkspace/`. Without the stamp the folder is plain, so the synced copy
    // of every tracked file below it is offered to the repo as new — thousands of them, which is
    // exactly what happened in one app (task yr6lagahaxf3ejmzinq4).
    const root = tree();
    expect(existsSync(join(root, '.guide'))).toBe(false);
    runCheckSomewhere('true', root);
    expect(readFileSync(join(root, '.guide', '.gitignore'), 'utf8')).toBe('*\n');
  });

  it('clears the whole pool, and nothing outside it', () => {
    const root = tree();
    runCheckSomewhere('true', root);
    expect(existsSync(join(root, '.guide', 'checkspace'))).toBe(true);
    clearCheckspace(root);
    expect(existsSync(join(root, '.guide', 'checkspace'))).toBe(false);
    expect(existsSync(join(root, 'src', 'a.txt'))).toBe(true);
  });
});

describe('a copy that is still being made', () => {
  it('waits out a first sync that runs past the old 5s cap while it shows progress', () => {
    const root = tree();
    useRecipes({
      ...SEED,
      sync: {
        ...SEED.sync,
        cmd: ['sh', '-c', 'for i in 1 2 3 4 5 6; do echo .; sleep 1; done; exec "$@"', 'sync', ...SEED.sync.cmd],
      },
    });
    const run = runCheckSomewhere('cat src/a.txt', root);
    expect(run.place).toBe('copy');
    expect(run.output).toBe('original');
  }, slow(30_000));

  it('marks itself warm once the first sync has finished, and lets go of its lock', async () => {
    const root = tree();
    const run = runCheckSomewhere('cat src/a.txt', root);
    expect(run.place).toBe('copy');
    expect(existsSync(`${run.cwd}.warm`)).toBe(true);
    expect(existsSync(`${run.cwd}.warming`)).toBe(false);
  });

  // macOS fakesync (openrsync) gives up on the whole copy at the first listed path it cannot stat.
  // The VCS lists two such paths: a tracked file deleted from the working tree, and a tracked symlink
  // whose target is gone. One dangling link left this app's copies empty for weeks (2026-10-17).
  function treeGitListsMissingPathsOf(): string {
    const root = tree();
    execFileSync(SEED.vcs.name, ['init', '-q'], { cwd: root });
    writeFileSync(join(root, '.gitignore'), 'node_modules/\n');
    writeFileSync(join(root, 'src', 'deleted.ts'), 'x');
    symlinkSync(join(root, 'nowhere'), join(root, 'src', 'dangling'));
    execFileSync(SEED.vcs.name, ['add', '-A'], { cwd: root });
    execFileSync(SEED.vcs.name, ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'x'], {
      cwd: root,
    });
    rmSync(join(root, 'src', 'deleted.ts'));
    return root;
  }

  it('finishes its sync and marks the copy warm when the VCS lists paths that are not there', async () => {
    const root = treeGitListsMissingPathsOf();
    const dir = join(realpathSync(root), '.guide', 'checkspace', 'a');
    mkdirSync(dir, { recursive: true });
    warmInBackground(realpathSync(root), dir);
    const until = Date.now() + slow(10_000);
    while (existsSync(`${dir}.warming`) && Date.now() < until)
      await new Promise(done => setTimeout(done, 50));
    expect(existsSync(`${dir}.warm`)).toBe(true);
    expect(readFileSync(join(dir, 'src', 'a.txt'), 'utf8')).toBe('original\n');
  });

  it('runs the check in the copy when the VCS lists paths that are not there', () => {
    const root = treeGitListsMissingPathsOf();
    const run = runCheckSomewhere('cat src/a.txt', root);
    expect(run.why).toBe('in private copy of tree, so nobody editing real one could affect it');
    expect(run.output).toBe('original');
  });
});

describe('the memory of checks that need the real tree', () => {
  it('records each command once', () => {
    const root = tree();
    learnRealTree(root, 'make e2e');
    learnRealTree(root, 'make e2e');
    const held = readFileSync(join(root, '.guide', 'checkspace', 'real-tree.txt'), 'utf8');
    expect(held.trim().split('\n')).toEqual(['make e2e']);
    expect(learntRealTree(root, 'make unit')).toBe(false);
  });
});

describe('a check that names the tree by absolute path', () => {
  it('runs where it says, because a copy could not have isolated it anyway', () => {
    const root = tree();
    const run = runCheckSomewhere(`cat ${root}/src/a.txt`, root);
    expect(run.place).toBe('real');
    expect(run.why).toContain('absolute path');
  });
});
