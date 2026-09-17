/**
 * End-to-end probe of the Board panel's `createTask` intent against the BUILT bundle.
 *
 * WHY: the host used to hand `capture-message` a JSON payload, which that command's user-words
 * filter dropped with "capture-message: skipped" — every task typed into the panel was silently
 * thrown away. A unit test over `captureWords` cannot catch a STALE BUNDLE, which is exactly what
 * happened, so this drives `dist/extension.cjs` itself: it stubs `vscode`, activates the extension
 * against a THROWAWAY project root, delivers a real `createTask` intent through the webview message
 * listener the host registered, and then asks the tracker in that root whether a message was queued.
 *
 * Usage: node scripts/create-task-intent-probe.mjs [rootDir]
 * Exits 0 when the message landed in that root's triage queue.
 */
import { spawnSync } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import Module, { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = resolve(fileURLToPath(new URL('..', import.meta.url)));
const ROOT = process.argv[2] || mkdtempSync(join(tmpdir(), 'harness-probe-'));
const bundle = join(here, 'dist', 'extension.cjs');
const log = [];
const registry = new Map();
let listener = null;

const say = line => {
  log.push(String(line));
  console.error(`[host] ${line}`);
};

const webview = {
  html: '',
  postMessage() {},
  onDidReceiveMessage(fn) {
    listener = fn;
    return { dispose() {} };
  },
  asWebviewUri: uri => `vscode-resource:${uri.path ?? uri.fsPath ?? ''}`,
  cspSource: 'vscode-resource:',
};

const vscode = {
  commands: {
    registerCommand(name, fn) {
      registry.set(name, fn);
      return { dispose: () => registry.delete(name) };
    },
    executeCommand() {},
  },
  window: {
    createOutputChannel: () => ({
      name: 'Progress Harness',
      appendLine: say,
      clear() {},
      show() {},
      dispose() {},
    }),
    createWebviewPanel: () => ({
      webview,
      reveal() {},
      onDidDispose: () => ({ dispose() {} }),
    }),
    registerWebviewViewProvider: id => ({ dispose() {}, id }),
    activeTextEditor: undefined,
    showInformationMessage: () => undefined,
    showWarningMessage: m => say(`WARN ${m}`),
    showErrorMessage: m => say(`ERROR ${m}`),
    showOpenDialog: () => undefined,
  },
  workspace: {
    getConfiguration: () => ({
      get(key, dflt) {
        if (key === 'mcp.enabled') return false;
        // Watch OFF on purpose: this probe checks that the words reach the QUEUE. Leaving the
        // watcher on would spawn real worker subprocesses in a throwaway root.
        if (key === 'watchEnabled') return false;
        if (key === 'profiles') return [];
        if (key === 'roles') return [];
        if (key === 'activeProfile') return '';
        if (key === 'projectRoot') return ROOT;
        if (key === 'workerTimeoutMs') return 180000;
        return dflt;
      },
    }),
    get workspaceFolders() {
      return [{ uri: { fsPath: ROOT } }];
    },
    onDidChangeConfiguration: () => ({ dispose() {} }),
  },
  Uri: {
    joinPath: (...parts) => ({
      path: parts.map(p => (typeof p === 'string' ? p : (p.path ?? p.fsPath ?? ''))).join('/'),
    }),
  },
  ViewColumn: { One: 1 },
};

const origLoad = Module._load;
Module._load = function (request, parent, isMain) {
  if (request === 'vscode') return vscode;
  return origLoad.call(this, request, parent, isMain);
};

const requireLocal = createRequire(import.meta.url);
console.error(`[probe] root=${ROOT}`);
const ext = requireLocal(bundle);
const state = new Map();
ext.activate({
  extensionUri: { fsPath: here },
  subscriptions: [],
  workspaceState: {
    get: (k, d) => state.get(k) ?? d,
    update: (k, v) => {
      state.set(k, v);
      return Promise.resolve();
    },
  },
  globalState: { get: (k, d) => d, update: () => Promise.resolve() },
});
registry.get('progress-harness.openPanel')();
if (typeof listener !== 'function') {
  console.error('FAIL: the host registered no webview message listener');
  process.exit(1);
}

const ask = 'The board probe typed this task in by hand: the dock overlaps the last row on iPhone.';
const verify = 'the last row is fully visible above the dock on a 390x844 screen';
await listener({ type: 'createTask', ask, verify, summary: 'dock overlap', confirm: true });
// The capture is awaited inside the host, but the snapshot push it queues is not; give the
// in-process tracker a beat to settle before the process (and its store handle) goes away.
await new Promise(r => setTimeout(r, 3000));
await ext.deactivate?.();
await new Promise(r => setTimeout(r, 1500));

if (log.some(l => l.includes('capture-message: skipped'))) {
  console.error('FAIL: host log shows "capture-message: skipped" — the words were dropped');
  process.exit(1);
}

// Read the throwaway tracker back from a SEPARATE process, so nothing races the handle the host
// just released.
const res = spawnSync(
  process.execPath,
  [join(here, 'dist', 'guide-cli.cjs'), 'step', '{"role":"triage"}'],
  { cwd: ROOT, encoding: 'utf8' },
);
const out = `${res.stdout ?? ''}${res.stderr ?? ''}`;
console.error('--- triage page from the throwaway root ---');
console.error(out);
if (!out.includes(ask.slice(0, 40))) {
  console.error('FAIL: the triage queue in the throwaway root does not carry the typed words');
  process.exit(1);
}
console.error('PASS: createTask intent queued a message the triage lane is being handed');
process.exit(0);
