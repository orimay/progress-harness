// oxlint-disable no-empty-function, typescript/no-unsafe-assignment, typescript/no-unsafe-call, typescript/no-unsafe-member-access, typescript/no-unsafe-return -- see below
// A dev-only .mjs script: it imports the BUILT bundle and drives it through a hand-made
// `vscode` stub, so every value here is `any` to the type-aware rules and every stub method
// is an empty noop on purpose. There are no types at this boundary to check against.
/**
 * Headless activation smoke of the BUILT extension bundle against the LIVE tracker daemon.
 * Run with the repo root as PROGRESS_HARNESS_ROOT (or the first workspace folder on this machine).
 *     node scripts/activation-smoke.mjs /Users/dmitriibaranov/Projects/private
 *
 * Exits 0 with a readable board snapshot when the real daemon is up; exits 1 on any error,
 * including an `ERROR` line in the extension's output channel.
 * No window, no subprocess bridge — this is the in-process host path verified end-to-end.
 */
import './isolate-host-state.mjs';
import { createRequire } from 'node:module';
import Module from 'node:module';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// oxlint-disable-next-line typescript/prefer-nullish-coalescing -- `||` is the point here: an EMPTY string falls back too, which `??` would keep.
const ROOT = process.argv[2] || process.env.PROGRESS_HARNESS_ROOT || process.cwd();
const bundle = resolve(fileURLToPath(new URL('..', import.meta.url)), 'dist', 'extension.cjs');

const captured = [];
// Every line the extension writes to its output channel; activation errors land here, not in a throw.
const logLines = [];
const registry = new Map();
// Settings written through `update`, visible to later `get`/`inspect` calls.
const written = new Map();

const vscode = {
  commands: {
    registerCommand(name, fn) {
      registry.set(name, fn);
      return {
        dispose() {
          registry.delete(name);
        },
      };
    },
    executeCommand() {},
  },
  window: {
    createOutputChannel: () => ({
      name: 'Progress Harness',
      appendLine(line) {
        logLines.push(line);
      },
      clear() {},
      show() {},
      dispose() {},
    }),
    createWebviewPanel: () => {
      const webview = {
        html: '',
        postMessage(msg) {
          captured.push(msg);
        },
        onDidReceiveMessage: () => () => undefined,
        asWebviewUri: uri =>
          `https://file+.vscode-resource.vscode-cdn.net${uri.path ?? uri.fsPath ?? ''}`,
        cspSource: 'https://file+.vscode-resource.vscode-cdn.net',
      };
      return { webview, reveal() {}, onDidDispose: () => () => undefined };
    },
    registerWebviewViewProvider(id) {
      return { dispose() {}, id };
    },
    activeTextEditor: undefined,
    onDidChangeTextEditorSelection: () => ({ dispose() {} }),
    onDidChangeActiveTextEditor: () => ({ dispose() {} }),
    showInformationMessage: () => undefined,
    showWarningMessage: () => undefined,
    showErrorMessage: () => undefined,
  },
  workspace: {
    getConfiguration: () => ({
      get(key, dflt) {
        if (written.has(key)) return written.get(key);
        if (key === 'mcp.enabled') return false;
        if (key === 'profiles')
          return [{ name: 'default', backend: 'claude', models: ['claude-sonnet-4-5'] }];
        if (key === 'roles')
          return [
            { role: 'triage', profile: 'default' },
            { role: 'task', profile: 'default' },
          ];
        if (key === 'activeProfile') return 'default';
        if (key === 'watchEnabled') return true;
        if (key === 'workerTimeoutMs') return 180000;
        return dflt;
      },
      inspect: key => ({ key, globalValue: written.get(key) }),
      update(key, value) {
        written.set(key, value);
        return Promise.resolve();
      },
    }),
    get workspaceFolders() {
      return [{ uri: { fsPath: ROOT } }];
    },
    onDidChangeConfiguration: () => ({ dispose() {} }),
  },
  Uri: {
    joinPath: (...parts) => ({
      path: `/smoke/${parts.map(p => (typeof p === 'string' ? p : (p.path ?? p.fsPath ?? ''))).join('/')}`,
    }),
  },
  ViewColumn: { One: 1 },
  ConfigurationTarget: { Global: 1, Workspace: 2, WorkspaceFolder: 3 },
};

// Patch require('vscode') inside the CJS bundle.
const origLoad = Module._load;
Module._load = function (request, parent, isMain) {
  if (request === 'vscode') return vscode;
  return origLoad.call(this, request, parent, isMain);
};

const requireLocal = createRequire(import.meta.url);
const t = msg => {
  console.error(`[smoke] ${msg}`);
};
t('loading bundle');
const ext = requireLocal(bundle);
t('bundle loaded, activating');
const state = new Map();
const ctx = {
  extensionUri: { fsPath: ROOT },
  subscriptions: [],
  workspaceState: {
    get: (k, d) => state.get(k) ?? d,
    update: (k, v) => {
      state.set(k, v);
      return Promise.resolve();
    },
  },
  globalState: { get: (_k, d) => d, update: () => Promise.resolve() },
};
ext.activate(ctx);
t('activate returned');

if (!registry.has('progress-harness.openPanel')) {
  console.error('FAIL: progress-harness.openPanel not registered');
  process.exit(1);
}

registry.get('progress-harness.openPanel')();

const deadline = Date.now() + 20_000;
let timer;
const framePromise = new Promise(resolve => {
  const poll = () => {
    if (Date.now() > deadline) {
      resolve(null);
      return;
    }
    const i = captured.findIndex(m => m?.type === 'snapshot');
    if (i >= 0) {
      resolve(captured[i]);
      return;
    }
    timer = setTimeout(poll, 200);
  };
  poll();
});

const frame = await framePromise;
ext.deactivate();
clearTimeout(timer);

// Assert the profile-aware snapshot surface before printing.
const payload = frame?.payload;
const dev = payload?.dev;
const requiredDev = [
  'profiles',
  'laneChains',
  'activeProfile',
  'accounts',
  'opencodeAvailable',
  'validateEnabled',
  'watchEnabled',
];
// `reportBoardIssue` logs every board error as `ERROR …` and activate() swallows its own throws,
// so a snapshot frame can still arrive after activation broke: the log is the only witness.
const errorLines = logLines.filter(line => line.startsWith('ERROR '));
if (errorLines.length) {
  console.error(`FAIL: the output channel logged ${errorLines.length} error(s):`);
  for (const line of errorLines) console.error(`  ${line}`);
  process.exitCode = 1;
} else if (!payload) {
  console.error('FAIL: no snapshot frame within timeout');
  process.exitCode = 1;
} else {
  const missing = requiredDev.filter(k => !(k in (dev ?? {})));
  if (missing.length) {
    console.error(
      `FAIL: dev block missing fields: ${missing.join(', ')} (got ${JSON.stringify(dev)})`,
    );
    process.exitCode = 1;
  } else if (!dev.profiles.length || !dev.laneChains.length) {
    console.error(`FAIL: profiles/laneChains not populated: ${JSON.stringify(dev)}`);
    process.exitCode = 1;
  } else {
    // Drain-aware stdout write: the JSON is large and a piped consumer may be slow; forcing
    // process.exit right after a synchronous write can truncate. Backpressure via 'drain'.
    await new Promise(resolveWrite => {
      process.stdout.write(JSON.stringify(frame, null, 2) + '\n', () => {
        resolveWrite();
      });
    });
    process.exit(0);
  }
}
// The live daemon connection keeps the event loop alive: exit explicitly on every failure path.
process.exit();
