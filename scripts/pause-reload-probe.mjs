// oxlint-disable no-empty-function, typescript/no-unsafe-argument, typescript/no-unsafe-assignment, typescript/no-unsafe-call, typescript/no-unsafe-member-access, typescript/no-unsafe-return -- see activation-smoke.mjs
/**
 * A PAUSE SURVIVES A WINDOW RELOAD — a headless run of the BUILT bundle.
 *
 *     npm run build && node scripts/pause-reload-probe.mjs
 *
 * Every "window" is its own Node process loading `dist/extension.cjs` behind the `vscode` stub
 * (`side-by-side-smoke.mjs`), so a reload is one process exiting and the next one activating on
 * the SAME scratch tracker. The tracker holds an unprocessed message and an open task throughout;
 * a fake `opencode` on PATH records every worker run in a file and exits, so the message stays
 * waiting. Phases, in order:
 *
 *   1. Pause pressed on the board, then reload → opens PAUSED, `lane.paused`, zero workers.
 *   2. Continue work pressed, then reload → opens RUNNING, at least one worker.
 *   3. `guide pause` in a terminal, then reload → opens PAUSED, zero workers.
 *   4. `guide resume` in a terminal, then reload → opens RUNNING, at least one worker.
 *
 * Exits 0 with one PASS line per check; 1 on the first failure.
 */
import './isolate-host-state.mjs';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import Module, { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const PKG = resolve(fileURLToPath(new URL('..', import.meta.url)));
const CLI = join(PKG, 'dist', 'guide-cli.cjs');
const sleep = ms => new Promise(r => setTimeout(r, ms));
const SENTINEL = root => join(root, '.guide', 'stop-requested');

// ── one window: `node pause-reload-probe.mjs host <root> <press> <runs-file>` ─────────────────────
if (process.argv[2] === 'host') {
  await import('./isolate-host-state.mjs');
  const { applyDelta } = await import('../src/shared/board-delta.ts');
  const [, , , ROOT, PRESS, RUNS] = process.argv;
  const logs = [];
  const registry = new Map();
  let intent;
  let board;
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
      createOutputChannel: () => ({ appendLine: l => logs.push(l), clear() {}, show() {}, dispose() {} }),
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
          asWebviewUri: uri => `https://probe${uri.path ?? ''}`,
          cspSource: 'https://probe',
        };
        return { webview, reveal() {}, onDidDispose: () => ({ dispose() {} }) };
      },
      registerWebviewViewProvider: () => ({ dispose() {} }),
      activeTextEditor: undefined,
      onDidChangeActiveTextEditor: () => ({ dispose() {} }),
      onDidChangeTextEditorSelection: () => ({ dispose() {} }),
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
      workspaceFolders: [{ uri: { fsPath: ROOT } }],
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
  const deadline = Date.now() + 60_000;
  while (!(board?.root === ROOT && logs.some(l => l.startsWith(`automatic spawning in ${ROOT} is`)))) {
    if (Date.now() > deadline) break;
    await sleep(250);
  }
  const opening = logs.find(l => l.startsWith(`automatic spawning in ${ROOT} is`)) ?? '(no opening line)';
  const pausedOnBoard = board?.lane?.paused;
  // Watch for workers: a running window gets one within seconds; a paused one gets none in 20s.
  const runs = () => (existsSync(RUNS) ? readFileSync(RUNS, 'utf8').split('\n').filter(Boolean).length : 0);
  const watchUntil = Date.now() + 20_000;
  while (Date.now() < watchUntil && runs() === 0) await sleep(250);
  const workers = runs();
  const sentinelBeforePress = existsSync(join(ROOT, '.guide', 'stop-requested'));
  if (PRESS === 'pause') intent({ type: 'setPaused', paused: true });
  if (PRESS === 'continue') intent({ type: 'setPaused', paused: false });
  await sleep(1_000);
  const pausedAfterPress = board?.lane?.paused;
  await ext.deactivate();
  console.log(JSON.stringify({ opening, pausedOnBoard, workers, sentinelBeforePress, pausedAfterPress }));
  process.exit(0);
}

// ── the orchestrator ───────────────────────────────────────────────────────────────────────────
const WORK = mkdtempSync('/tmp/ph-pause-reload-');
const ROOT = join(WORK, 'folder');
const BIN = join(WORK, 'bin');
const RUNS = join(WORK, 'runs.txt');
for (const dir of [ROOT, BIN]) mkdirSync(dir, { recursive: true });
const env = { ...process.env, GUIDE_PROJECT_ROOT: ROOT, GUIDE_DB_DIR: ROOT, PATH: `${BIN}:${process.env.PATH ?? ''}` };
const guide = (...args) =>
  execFileSync(process.execPath, [CLI, ...args], { cwd: ROOT, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
const stopDaemons = () => {
  try {
    execFileSync('pkill', ['-f', `surrealkv:${WORK}`]);
  } catch {
    /* nothing left to stop */
  }
};
process.on('exit', stopDaemons);

writeFileSync(
  join(BIN, 'opencode'),
  `#!${process.execPath}
if (process.argv[2] !== 'run') process.exit(0);
require('node:fs').appendFileSync(${JSON.stringify(RUNS)}, process.pid + '\\n');
`,
);
chmodSync(join(BIN, 'opencode'), 0o755);

console.error(`[pause-reload] scratch tracker ${ROOT} (a cold daemon start takes a few seconds)`);
guide('capture-message', 'probe message that nobody processes');
guide('step', JSON.stringify({ page: 'capture', ask: 'probe task', verify: 'never', summary: 'probe task', confirm: true }));

let failed = false;
function check(what, ok, detail) {
  console.log(`${ok ? 'PASS' : 'FAIL'} ${what} — ${detail}`);
  if (!ok) failed = true;
}
function window(press) {
  rmSync(RUNS, { force: true });
  const out = execFileSync(
    process.execPath,
    [fileURLToPath(import.meta.url), 'host', ROOT, press, RUNS],
    { cwd: ROOT, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] },
  );
  return JSON.parse(out.trim().split('\n').pop());
}
const opensPaused = (label, w) => {
  check(`${label}: logs the folder opening PAUSED`, w.opening.includes('is PAUSED'), w.opening);
  check(`${label}: board paints lane.paused === true`, w.pausedOnBoard === true, `lane.paused=${w.pausedOnBoard}`);
  check(`${label}: spawns zero workers with a message waiting`, w.workers === 0, `${w.workers} worker run(s) in 20s`);
  check(`${label}: opening left the sentinel on disk`, w.sentinelBeforePress === true, `${SENTINEL(ROOT)} present=${w.sentinelBeforePress}`);
};
const opensRunning = (label, w) => {
  check(`${label}: logs the folder opening RUNNING`, w.opening.includes('is RUNNING'), w.opening);
  check(`${label}: spawns at least one worker`, w.workers >= 1, `${w.workers} worker run(s)`);
};

try {
  const first = window('pause');
  check('1a. pause phase: first window opens RUNNING', first.opening.includes('is RUNNING'), first.opening);
  check('1b. pause phase ends paused', first.pausedAfterPress === true && existsSync(SENTINEL(ROOT)), `lane.paused=${first.pausedAfterPress}, sentinel ${existsSync(SENTINEL(ROOT))}`);
  const second = window('continue');
  opensPaused('1c. reopen after board Pause', second);
  check('2a. Continue work pressed clears the pause', second.pausedAfterPress === false && !existsSync(SENTINEL(ROOT)), `lane.paused=${second.pausedAfterPress}, sentinel ${existsSync(SENTINEL(ROOT))}`);
  opensRunning('2b. reopen after Continue work (control)', window('none'));
  guide('pause');
  opensPaused('3. reopen after `guide pause`', window('none'));
  guide('resume');
  opensRunning('4. reopen after `guide resume`', window('none'));
} catch (err) {
  failed = true;
  console.error(`FAIL ${err instanceof Error ? err.message : String(err)}`);
} finally {
  stopDaemons();
  rmSync(WORK, { force: true, recursive: true });
}
process.exit(failed ? 1 : 0);
