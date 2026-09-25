// oxlint-disable no-empty-function, typescript/no-unsafe-argument, typescript/no-unsafe-assignment, typescript/no-unsafe-call, typescript/no-unsafe-member-access, typescript/no-unsafe-return -- see activation-smoke.mjs
/**
 * TWO TRACKER FOLDERS SIDE BY SIDE IN ONE HOST — a headless run of the BUILT bundle.
 *
 *     npm run build && node --experimental-strip-types scripts/side-by-side-smoke.mjs
 *
 * One Node process stands in for the extension host (the `vscode` stub is the technique
 * `activation-smoke.mjs` uses). Two throwaway folders get a tracker each, on their own daemons, and
 * a fake `opencode` on PATH plays the task worker: it logs one progress line a second through the
 * worker's `guide` shim. The run then checks, off the host's own board frames and log lines:
 *
 *   1. folder A's lane runs a worker on A's task;
 *   2. with the board switched to folder B, A's worker keeps running and A's task keeps gaining
 *      work-log lines, while the board paints B;
 *   3. switching back to A paints A's live state — lane working, worker alive, the feed from
 *      before the switch — and A was opened once and its lanes never stopped;
 *   4. "add folder" through the (stubbed) OS folder dialog imports a folder that holds `.guide`
 *      and creates one in a folder that has none; every tab stays open, and a rename shows;
 *   5. once `deactivate()` resolves, the host appends nothing to `.guide/harness.log` and starts no
 *      process, even while its workers are killed under it.
 *
 * Exits 0 and prints one PASS line per check; exits 1 on the first failure. Stops its workers and
 * daemons and removes its folders on the way out.
 */
import './isolate-host-state.mjs';
import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import Module, { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { applyDelta } from '../src/shared/board-delta.ts';

const require = createRequire(import.meta.url);
const PKG = resolve(fileURLToPath(new URL('..', import.meta.url)));
const CLI = join(PKG, 'dist', 'guide-cli.cjs');
const WORK = mkdtempSync('/tmp/ph-side-');
const A = join(WORK, 'folder-a');
const B = join(WORK, 'folder-b');
/** Added through the folder dialog: C already holds a tracker, D holds none. */
const C = join(WORK, 'folder-c');
const D = join(WORK, 'folder-d');
const BIN = join(WORK, 'bin');
/** How long one fake worker run lasts, in one-second ticks. Longer than the whole check. */
const TICKS = 90;
const HOST_PATH = process.env.PATH ?? '';

const say = msg => {
  console.error(`[side-by-side] ${msg}`);
};
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function until(what, cond, ms = 60_000) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (cond()) return;
    await sleep(250);
  }
  throw new Error(`timed out after ${ms / 1000}s waiting for: ${what}`);
}
function check(what, ok, detail = '') {
  if (!ok) throw new Error(`${what}${detail ? ` — ${detail}` : ''}`);
  console.log(`PASS ${what}${detail ? ` — ${detail}` : ''}`);
}

/**
 * Every process that names `dir` on its command line OR in its environment. The daemons carry it
 * as their store path; a worker's `guide` call carries it only in `GUIDE_PROJECT_ROOT` and its
 * cwd, so `pkill -f` misses it — and once its worker is killed it lives on, orphaned, and starts
 * its folder's daemon again (seen 2026-09-26).
 */
function pidsUsing(dir) {
  // `ps` gets the PATH from before BIN joined it, or it would list itself on every pass.
  return execFileSync('ps', ['-AwwE', '-o', 'pid=,command='], {
    encoding: 'utf8',
    env: { ...process.env, PATH: HOST_PATH },
  })
    .split('\n')
    .filter(line => line.includes(dir))
    .map(line => Number.parseInt(line, 10))
    .filter(pid => pid > 0 && pid !== process.pid);
}
/**
 * Kill everything `pidsUsing(dir)` finds, pass after pass until one finds nothing. Returns what is
 * still there after a minute — the host goes on spawning tracker calls for a while after
 * `deactivate()`, so the first passes are rarely the last.
 */
async function stopEverythingIn(dir) {
  const deadline = Date.now() + 60_000;
  for (let pids = pidsUsing(dir); pids.length > 0; pids = pidsUsing(dir)) {
    if (Date.now() > deadline) return pids;
    for (const pid of pids) {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        /* already gone */
      }
    }
    await sleep(500);
  }
  return [];
}

/**
 * Record every `harness.log` append and every child process the host starts from now on, until
 * `stop()`. The smoke's own `ps` / `pkill` calls are left out.
 */
function watchHostAfterTeardown() {
  const writes = [];
  const spawns = [];
  const fs = require('node:fs');
  const cp = require('node:child_process');
  const saved = [];
  const patch = (mod, name, wrap) => {
    const orig = mod[name];
    saved.push(() => {
      mod[name] = orig;
    });
    mod[name] = function (...args) {
      wrap(...args);
      return orig.apply(this, args);
    };
  };
  patch(fs, 'appendFileSync', (path, data) => {
    if (String(path).endsWith(join('.guide', 'harness.log'))) writes.push(`log: ${String(data).trim()}`);
  });
  for (const name of ['spawn', 'spawnSync', 'execFile', 'execFileSync', 'exec', 'execSync', 'fork']) {
    patch(cp, name, (cmd, args) => {
      if (cmd === 'ps' || cmd === 'pkill') return;
      spawns.push(`${name}: ${cmd} ${Array.isArray(args) ? args.join(' ').slice(0, 160) : ''}`);
    });
  }
  return {
    writes,
    spawns,
    stop: () => {
      for (const undo of saved) undo();
    },
  };
}

/** One tracker call in `root`, through the same bundled CLI a worker's shim runs. */
function guide(root, payload) {
  return execFileSync(process.execPath, [CLI, 'step', JSON.stringify(payload)], {
    cwd: root,
    env: { ...process.env, GUIDE_PROJECT_ROOT: root, GUIDE_DB_DIR: root },
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
  });
}
function fileTask(root, ask) {
  const out = guide(root, {
    page: 'capture',
    ask,
    verify: 'ticks logged',
    summary: ask,
    confirm: true,
  });
  const id = /✓ filed ([a-z0-9]{20})/.exec(out)?.[1];
  if (!id) throw new Error(`could not file a task in ${root}: ${out}`);
  return id;
}
/** The worker's tick lines on a task, read straight off that folder's tracker. */
function ticksOn(root, id) {
  return (guide(root, { page: 'progress', task: id }).match(/tick \d+ from pid/g) ?? []).length;
}

/** The `finally` below only covers the host run. A throw before it (a cold daemon that never
 *  answers `fileTask`) or a Ctrl-C would leave each folder's tracker daemon running; their command
 *  line carries WORK, so every exit stops them. */
const stopDaemons = () => {
  try {
    execFileSync('pkill', ['-f', `surrealkv:${WORK}`]);
  } catch {
    /* nothing left to stop */
  }
};
process.on('exit', stopDaemons);
process.on('SIGINT', () => process.exit(130));
process.on('SIGTERM', () => process.exit(143));

// ── the two folders and the fake worker ──────────────────────────────────────────────────────
for (const dir of [A, B, C, D, BIN]) mkdirSync(dir, { recursive: true });
say(`filing a task in each folder under ${WORK} (a cold daemon start takes a few seconds each)`);
const taskA = fileTask(A, 'folder A task');
const taskB = fileTask(B, 'folder B task');
const taskC = fileTask(C, 'folder C task');
writeFileSync(
  join(BIN, 'opencode'),
  `#!${process.execPath}
const { readFileSync } = require('node:fs');
const { execFileSync } = require('node:child_process');
// Only a worker run reads a brief; \`opencode models\` (the host's roster discovery) gets nothing.
if (process.argv[2] !== 'run') process.exit(0);
const id = /task:([a-z0-9]{20})/.exec(readFileSync(0, 'utf8'))?.[1];
if (!id) process.exit(0);
const step = p => { try { execFileSync('guide', ['step', JSON.stringify(p)], { stdio: 'ignore' }); } catch {} };
step({ page: 'start', task: id });
for (let i = 1; i <= ${TICKS}; i++) {
  step({ page: 'progress', task: id, text: 'tick ' + i + ' from pid ' + process.pid });
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1000);
}
`,
);
chmodSync(join(BIN, 'opencode'), 0o755);
process.env.PATH = `${BIN}:${process.env.PATH ?? ''}`;

// ── the host ──────────────────────────────────────────────────────────────────────────────────
const logs = [];
const registry = new Map();
let intent;
let board;
/** The folders the stubbed OS folder dialog hands back, one per `addFolderTab`. */
const dialogPicks = [];
const settings = {
  profiles: [{ name: 'fake', backend: 'opencode', models: ['fake-model'] }],
  laneChains: ['task', 'triage'].map(role => ({
    role,
    steps: [{ profile: 'fake', model: 'fake-model' }],
  })),
};
const vscode = {
  commands: {
    registerCommand(name, fn) {
      registry.set(name, fn);
      return { dispose() {} };
    },
    executeCommand: () => Promise.resolve(),
  },
  window: {
    createOutputChannel: () => ({
      appendLine: line => logs.push(line),
      clear() {},
      show() {},
      dispose() {},
    }),
    createWebviewPanel: () => {
      const webview = {
        html: '',
        postMessage(msg) {
          if (msg?.type === 'snapshot') board = msg.payload;
          else if (msg?.type === 'patch' && board) board = applyDelta(board, msg.delta);
        },
        onDidReceiveMessage: fn => {
          intent = fn;
          return { dispose() {} };
        },
        asWebviewUri: uri => `https://smoke${uri.path ?? ''}`,
        cspSource: 'https://smoke',
      };
      return { webview, reveal() {}, onDidDispose: () => ({ dispose() {} }) };
    },
    registerWebviewViewProvider: () => ({ dispose() {} }),
    activeTextEditor: undefined,
    onDidChangeActiveTextEditor: () => ({ dispose() {} }),
    onDidChangeTextEditorSelection: () => ({ dispose() {} }),
    showOpenDialog: () => {
      const dir = dialogPicks.shift();
      return Promise.resolve(dir ? [{ fsPath: dir }] : undefined);
    },
    showInformationMessage: () => Promise.resolve(undefined),
    showWarningMessage: () => Promise.resolve(undefined),
    showErrorMessage: () => Promise.resolve(undefined),
  },
  workspace: {
    getConfiguration: () => ({
      get: (key, dflt) => settings[key] ?? dflt,
      inspect: key => (key in settings ? { globalValue: settings[key] } : {}),
      update: (key, value) => {
        settings[key] = value;
        return Promise.resolve();
      },
    }),
    workspaceFolders: [{ uri: { fsPath: A } }],
    onDidChangeConfiguration: () => ({ dispose() {} }),
  },
  Uri: { joinPath: (...parts) => ({ path: parts.map(p => p.path ?? p.fsPath ?? p).join('/') }) },
  ViewColumn: { One: 1 },
  ConfigurationTarget: { Global: 1 },
};
const origLoad = Module._load;
Module._load = function (request, parent, isMain) {
  if (request === 'vscode') return vscode;
  return origLoad.call(this, request, parent, isMain);
};
const ext = require(join(PKG, 'dist', 'extension.cjs'));
const state = new Map();
ext.activate({
  extensionUri: { fsPath: PKG },
  subscriptions: [],
  workspaceState: {
    get: (k, d) => state.get(k) ?? d,
    update: (k, v) => {
      state.set(k, v);
      return Promise.resolve();
    },
  },
  globalState: { get: (_k, d) => d, update: () => Promise.resolve() },
});
registry.get('progress-harness.openPanel')();
intent({ type: 'boot' });

const workerOn = id => board?.agents.find(a => a.alive && a.role === 'task' && a.taskId === id);
let failed = false;
try {
  await until(
    'the board on folder A',
    () => board?.root === A && board.tasks.some(t => t.id === taskA),
  );
  intent({ type: 'setPaused', paused: false });
  await until("a task worker on A's task", () => workerOn(taskA) !== undefined);
  await until("the first tick on A's task", () => ticksOn(A, taskA) > 0);
  check("1. folder A's lane runs a worker on A's task", true, `task ${taskA}`);

  intent({ type: 'setTrackerRoot', dir: B });
  await until(
    'the board on folder B',
    () => board?.root === B && board.tasks.some(t => t.id === taskB),
  );
  const whenLeft = ticksOn(A, taskA);
  await sleep(8_000);
  const whileAway = ticksOn(A, taskA);
  check(
    '2a. the board paints folder B, not A',
    board.root === B && !board.tasks.some(t => t.id === taskA),
    `root ${board.root}, tasks [${board.tasks.map(t => t.id).join(', ')}]`,
  );
  check(
    "2b. A's task keeps progressing while the board shows B",
    whileAway > whenLeft,
    `ticks on A's task went ${whenLeft} → ${whileAway} in 8s`,
  );
  const away = board.lane.elsewhere?.find(e => e.dir === A);
  check(
    "2c. B's board counts A's worker as running elsewhere",
    (away?.workers ?? 0) >= 1,
    JSON.stringify(board.lane.elsewhere),
  );

  intent({ type: 'setTrackerRoot', dir: A });
  await until(
    'the board back on folder A',
    () => board?.root === A && board.tasks.some(t => t.id === taskA),
  );
  await until("A's lane painted working", () => board.lane.task === 'working');
  const back = board.tasks.find(t => t.id === taskA);
  const shownTicks = (back?.workLog ?? []).filter(e => /tick \d+ from pid/.test(e.text)).length;
  check(
    "3a. back on A: A's lane is running and its worker alive",
    !board.lane.paused && board.lane.task === 'working' && workerOn(taskA) !== undefined,
    `lane.task=${board.lane.task}, paused=${board.lane.paused}, worker ${workerOn(taskA)?.name}`,
  );
  check(
    "3b. back on A: A's task shows the ticks logged while away",
    shownTicks >= whileAway,
    `${shownTicks} ticks on the card`,
  );
  check(
    "3c. back on A: A's feed still holds what happened before the switch",
    board.activity.some(e => e.text.startsWith('resumed by you')),
    `${board.activity.length} feed lines`,
  );
  const opened = logs.filter(l => l.startsWith(`opened ${A} `)).length;
  // Any lane stopping after A was resumed is a restart — B's lanes never start (B opens paused).
  const resumedAt = logs.findIndex(l => l.startsWith(`spawning in ${A} resumed`));
  const stops = logs.slice(resumedAt).filter(l => /supervisor( \[[^\]]*\])?: stopped/.test(l));
  check(
    '3d. A was opened once and none of its lanes was restarted',
    resumedAt >= 0 && opened === 1 && stops.length === 0,
    `opened ${opened}×, lane stops after resume: ${stops.length}`,
  );
  check(
    '3e. the switch back said A was still running',
    logs.some(l => l.startsWith(`board switched to ${A}`) && l.includes('already open here')),
  );

  dialogPicks.push(C);
  intent({ type: 'addFolderTab' });
  await until(
    'the board on added folder C',
    () => board?.root === C && board.tasks.some(t => t.id === taskC),
  );
  check(
    '4a. adding a folder that holds .guide imports its tracker as the active tab',
    board.tabs.find(t => t.active)?.root === C && logs.includes(`folder tab imported: ${C}`),
    `active ${board.tabs.find(t => t.active)?.root}, tasks [${board.tasks.map(t => t.id).join(', ')}]`,
  );
  dialogPicks.push(D);
  intent({ type: 'addFolderTab' });
  await until('the board on added folder D', () => board?.root === D);
  check(
    '4b. adding a folder without .guide creates one there',
    existsSync(join(D, '.guide')) && logs.includes(`folder tab created: ${D}`),
    `${D}/.guide exists: ${existsSync(join(D, '.guide'))}`,
  );
  intent({ type: 'renameFolderTab', root: B, name: 'Bee' });
  await until('the rename on B', () => board?.tabs.some(t => t.root === B && t.name === 'Bee'));
  const tabRoots = board.tabs.map(t => t.root);
  check(
    '4c. all four folders are still open tabs, in order, and B shows its new name',
    tabRoots.join() === [A, B, C, D].join() &&
      !logs.some(l => l.startsWith('folder tab closed')) &&
      board.tabs.find(t => t.root === B)?.renamed === true,
    JSON.stringify(board.tabs.map(t => ({ root: t.root, name: t.name, active: t.active }))),
  );
  const ticksNow = ticksOn(A, taskA);
  check(
    '4d. A keeps working behind the other tabs, and its tab says so',
    ticksNow > whileAway && board.tabs.find(t => t.root === A)?.working === true,
    `ticks on A's task ${whileAway} → ${ticksNow}; A's tab ${JSON.stringify(board.tabs.find(t => t.root === A))}`,
  );
} catch (err) {
  failed = true;
  console.error(`FAIL ${err instanceof Error ? err.message : String(err)}`);
  console.error(logs.slice(-40).join('\n'));
  console.error(
    JSON.stringify(
      { agents: board?.agents, lane: board?.lane, activity: board?.activity?.slice(0, 8) },
      null,
      1,
    ),
  );
} finally {
  // Stop the fake workers (their pids are on the claims the host registered), then the host.
  intent({ type: 'stopWorkers' });
  await sleep(2_000);
  await ext.deactivate();
  // A deactivated host is done: from here on it may neither write its log nor start a process.
  // Killing the workers below is what used to wake it (their exits ran the supervisor ~17s later).
  const afterTeardown = watchHostAfterTeardown();
  const stuck = await stopEverythingIn(WORK);
  if (stuck.length > 0) {
    failed = true;
    console.error(
      `FAIL teardown — still running after a minute of kills: pids [${stuck.join(', ')}]`,
    );
  }
  await sleep(20_000);
  afterTeardown.stop();
  if (afterTeardown.writes.length > 0 || afterTeardown.spawns.length > 0) {
    failed = true;
    console.error(
      `FAIL teardown — after deactivate() resolved the host wrote ${afterTeardown.writes.length} log line(s) and spawned ${afterTeardown.spawns.length} process(es):\n${[...afterTeardown.writes, ...afterTeardown.spawns].join('\n')}`,
    );
  } else {
    console.log('PASS 5. after deactivate() resolves the host writes no log line and spawns nothing');
  }
  rmSync(WORK, { force: true, recursive: true });
  // Anything that re-creates the folder now is caught here and cleaned up again, not failed.
  await sleep(3_000);
  if (existsSync(WORK) || pidsUsing(WORK).length > 0) {
    say(
      `teardown: ${WORK} came back holding [${existsSync(WORK) ? readdirSync(WORK, { recursive: true }).join(', ') : ''}], pids [${pidsUsing(WORK).join(', ')}] — cleaning again`,
    );
    await stopEverythingIn(WORK);
    rmSync(WORK, { force: true, recursive: true });
  }
}
process.exit(failed ? 1 : 0);
