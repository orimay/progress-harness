// oxlint-disable no-empty-function, typescript/no-unsafe-argument, typescript/no-unsafe-assignment, typescript/no-unsafe-call, typescript/no-unsafe-member-access, typescript/no-unsafe-return -- see below
// A dev-only .mjs script: it imports the BUILT bundle and drives it through a hand-made
// `vscode` stub, so every value here is `any` to the type-aware rules and every stub method
// is an empty noop on purpose. There are no types at this boundary to check against.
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
import './isolate-host-state.mjs';
import { mkdtempSync, readFileSync } from 'node:fs';
import Module, { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = resolve(fileURLToPath(new URL('..', import.meta.url)));
const ROOT = process.argv[2] || mkdtempSync(join(tmpdir(), 'harness-probe-'));
// Pin the tracker store to the throwaway root. Without this the probe would silently file into the
// LIVE tracker: findProjectRoot() finds no marker in a tmpdir and falls back to the ENTRY SCRIPT's
// directory, which walks up into this repo. GUIDE_DB_DIR is the only variable that redirects it
// (GUIDE_DB_URL/NS/DB are ignored), and it is inherited by the read-back child below.
process.env.GUIDE_DB_DIR = ROOT;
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
    showWarningMessage: m => {
      say(`WARN ${m}`);
    },
    showErrorMessage: m => {
      say(`ERROR ${m}`);
    },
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
  globalState: { get: (_k, d) => d, update: () => Promise.resolve() },
});
registry.get('progress-harness.openPanel')();
if (typeof listener !== 'function') {
  console.error('FAIL: the host registered no webview message listener');
  process.exit(1);
}

const ask = 'The board probe typed this task in by hand: the dock overlaps the last row on iPhone.';
const verify = 'the last row is fully visible above the dock on a 390x844 screen';
// The panel path wires the listener as `(msg) => void handleIntent(...)` (dist/extension.cjs:2931):
// the promise is DISCARDED, so this call resolves before the capture has even started. Awaiting it
// proves nothing — the probe has to watch the store instead, and must not deactivate until it has.
try {
  await listener({ type: 'createTask', ask, verify, summary: 'dock overlap', confirm: true });
} catch (err) {
  console.error(`FAIL: the host threw while handling the createTask intent — ${err?.stack ?? err}`);
  process.exit(1);
}

const guideDir = join(ROOT, '.guide');
const read = name => {
  try {
    return readFileSync(join(guideDir, name), 'utf8').trim();
  } catch {
    return '';
  }
};

/** One statement against the daemon this root's host started, or null while it is not up yet. */
const sql = async statement => {
  const port = read('port');
  const ns = read('namespace');
  if (port === '' || ns === '') return null;
  try {
    const res = await fetch(`http://127.0.0.1:${port}/sql`, {
      method: 'POST',
      headers: {
        'Accept': 'application/json',
        'Authorization': `Basic ${Buffer.from('root:root').toString('base64')}`,
        'Content-Type': 'text/plain',
        'surreal-ns': ns,
        'surreal-db': 'guide',
      },
      body: statement,
      signal: AbortSignal.timeout(10000),
    });
    return await res.json();
  } catch {
    return null;
  }
};

const needle = ask.slice(0, 40);
let landed = null;
const deadline = Date.now() + 120000;
while (Date.now() < deadline && landed === null) {
  await new Promise(r => setTimeout(r, 2000));
  const answer = await sql('SELECT text, state FROM message;');
  const rows = answer?.[0]?.result;
  if (Array.isArray(rows))
    landed = rows.find(row => String(row.text ?? '').includes(needle)) ?? null;
  if (log.some(l => l.includes('capture-message: skipped'))) {
    console.error('FAIL: host log shows "capture-message: skipped" — the words were dropped');
    process.exit(1);
  }
}

await ext.deactivate?.();
await new Promise(r => setTimeout(r, 1000));

if (landed === null) {
  console.error('--- last look at the throwaway root ---');
  console.error(JSON.stringify(await sql('SELECT text, state FROM message;'), null, 2));
  console.error('FAIL: no message in the throwaway root carries the typed words');
  process.exit(1);
}
console.error('--- the queued message ---');
console.error(JSON.stringify(landed, null, 2));
console.error('PASS: the createTask intent queued a message the triage lane is handed');
process.exit(0);
