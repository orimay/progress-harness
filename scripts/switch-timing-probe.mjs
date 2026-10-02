// oxlint-disable no-empty-function, typescript/no-unsafe-argument, typescript/no-unsafe-assignment, typescript/no-unsafe-call, typescript/no-unsafe-member-access, typescript/no-unsafe-return -- see activation-smoke.mjs
/**
 * HOW LONG A FOLDER TAB SWITCH TAKES — a headless run of the BUILT bundle.
 *
 *     npm run build && node --experimental-strip-types scripts/switch-timing-probe.mjs
 *
 * Two throwaway folders: A holds many tasks (a slow read), B a few. Each round asks for a repaint
 * of the folder on the board — what a busy folder's live writes do all the time — and switches
 * tabs right behind it, so the read of the folder being left is still in flight. It prints, per
 * switch, the host's own `SWITCH` line (pick to the picked folder's fresh board, and how many
 * frames of the other folder were painted first) and how many frames the board received showing
 * the folder it had just left. Exits 0 when no switch painted the folder left and every one took
 * under `LIMIT_MS`.
 */
import './isolate-host-state.mjs';
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import Module, { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { applyDelta } from '../src/shared/board-delta.ts';

const require = createRequire(import.meta.url);
const PKG = resolve(fileURLToPath(new URL('..', import.meta.url)));
const CLI = join(PKG, 'dist', 'guide-cli.cjs');
const WORK = mkdtempSync('/tmp/ph-switch-');
const A = join(WORK, 'folder-a');
const B = join(WORK, 'folder-b');
const BIN = join(WORK, 'bin');
const TASKS_A = 30;
const ROUNDS = 6;
const LIMIT_MS = 300;

const sleep = ms => new Promise(r => setTimeout(r, ms));
async function until(what, cond, ms = 60_000) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (cond()) return;
    await sleep(10);
  }
  throw new Error(`timed out after ${ms / 1000}s waiting for: ${what}`);
}
function fileTask(root, ask) {
  execFileSync(
    process.execPath,
    [CLI, 'step', JSON.stringify({ page: 'capture', ask, verify: 'n/a', summary: ask, confirm: true, checkDuplicates: false })],
    {
      cwd: root,
      env: { ...process.env, GUIDE_PROJECT_ROOT: root, GUIDE_DB_DIR: root },
      stdio: 'ignore',
    },
  );
}
const stopDaemons = () => {
  try {
    execFileSync('pkill', ['-f', WORK]);
  } catch {
    /* nothing left to stop */
  }
};
process.on('exit', stopDaemons);

for (const dir of [A, B, BIN]) mkdirSync(dir, { recursive: true });
console.error(`[switch-timing] filing ${TASKS_A} tasks in A and 2 in B under ${WORK}`);
for (let i = 0; i < TASKS_A; i++) fileTask(A, `folder A task ${i}`);
for (let i = 0; i < 2; i++) fileTask(B, `folder B task ${i}`);
// No real worker may start: every backend call answers nothing and exits.
writeFileSync(join(BIN, 'opencode'), `#!/bin/sh\nexit 0\n`);
chmodSync(join(BIN, 'opencode'), 0o755);
process.env.PATH = `${BIN}:${process.env.PATH ?? ''}`;

const logs = [];
const registry = new Map();
let intent;
let board;
/** Every frame the board received, as the folder it showed. */
const frames = [];
const settings = {
  profiles: [{ name: 'fake', backend: 'opencode', models: ['fake-model'] }],
  laneChains: [],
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
          else return;
          frames.push({ root: board.root, tasks: board.tasks.length });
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
    showOpenDialog: () => Promise.resolve(undefined),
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

const shows = (root, count) => () => board?.root === root && board.tasks.length === count;
let failures = 0;
try {
  await until('the board on folder A', shows(A, TASKS_A));
  intent({ type: 'setPaused', paused: true });
  // Open B once, so every timed switch is between two folders already running.
  intent({ type: 'setTrackerRoot', dir: B });
  await until('the board on folder B', shows(B, 2));
  intent({ type: 'setPaused', paused: true });
  await sleep(500);
  for (let round = 0; round < ROUNDS; round++) {
    const [from, to, count] = round % 2 === 0 ? [B, A, TASKS_A] : [A, B, 2];
    await sleep(300);
    // A repaint of the folder being left, in flight when the switch lands.
    intent({ type: 'boot' });
    const firstFrame = frames.length;
    const firstLog = logs.length;
    const started = Date.now();
    intent({ type: 'setTrackerRoot', dir: to });
    await until(`the switch to ${to}`, () => logs.slice(firstLog).some(l => l.startsWith('SWITCH ')));
    await until(`the board on ${to}`, shows(to, count));
    const seen = Date.now() - started;
    await sleep(300);
    const line = logs.slice(firstLog).find(l => l.startsWith('SWITCH '));
    const ms = Number(/after (\d+) ms/.exec(line)?.[1]);
    const left = frames.slice(firstFrame).filter(f => f.root === from).length;
    const ok = left === 0 && ms < LIMIT_MS;
    if (!ok) failures += 1;
    console.log(
      `${ok ? 'PASS' : 'FAIL'} ${from === A ? 'A→B' : 'B→A'}: ${line.replace(WORK, '…')}; board got ${left} frame(s) of the folder left (settled within ${seen} ms)`,
    );
  }
} catch (err) {
  failures += 1;
  console.log(`FAIL ${err instanceof Error ? err.message : String(err)}`);
} finally {
  await ext.deactivate();
  stopDaemons();
  rmSync(WORK, { force: true, recursive: true });
}
process.exit(failures === 0 ? 0 : 1);
