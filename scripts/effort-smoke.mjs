// oxlint-disable no-empty-function, typescript/no-unsafe-argument, typescript/no-unsafe-assignment, typescript/no-unsafe-call, typescript/no-unsafe-member-access, typescript/no-unsafe-return -- see below
// A dev-only .mjs script: it imports the BUILT bundle and drives it through a hand-made
// `vscode` stub, so every value here is `any` to the type-aware rules and every stub method
// is an empty noop on purpose. There are no types at this boundary to check against.
import './isolate-host-state.mjs';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
/**
 * Headless RUNNING harness for the per-stage effort selector: the BUILT extension host (real model
 * discovery, real settings writes) wired to the BUILT webview (real Vue dashboard) over HTTP, so a
 * browser can drive the actual "Who does each kind of work" rows.
 *
 *     node scripts/effort-smoke.mjs [--port 7391] [--settings /tmp/x.json] [--root <projectRoot>]
 *
 * Settings live in a JSON file, exactly as VS Code's global settings do: a page reload (or a fresh
 * run of this script against the same file) re-reads them, which is what makes "the choice
 * survives a Board reload" a real observation rather than a claim about a Vue ref.
 *
 * Prints `READY http://127.0.0.1:<port>` once the first snapshot is up, then serves until killed.
 * `GET /state` returns the persisted settings; `GET /snapshot` the latest board snapshot.
 */
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import Module from 'node:module';
import { extname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = resolve(fileURLToPath(new URL('..', import.meta.url)));
const arg = (name, dflt) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : dflt;
};
const PORT = Number(arg('port', '7391'));
const SETTINGS = arg('settings', '/tmp/progress-harness-effort-smoke.json');
// The monorepo root, two levels above this extension — derived rather than hardcoded, so the
// smoke runs from a clone anywhere. `--root` still overrides it.
const ROOT = arg('root', resolve(HERE, '..', '..'));

// ---------- settings: a real file, read on boot, written on every update ----------
const DEFAULTS = {
  'profiles': [
    { name: 'claude-default', backend: 'claude', claudeProfile: '', models: [] },
    { name: 'opencode', backend: 'opencode', models: [] },
  ],
  'roles': [
    { role: 'triage', profile: 'claude-default' },
    { role: 'task', profile: 'claude-default' },
    { role: 'validate', profile: 'off' },
  ],
  'activeProfile': 'claude-default',
  'watchEnabled': false,
  'workerTimeoutMs': 180000,
  'mcp.enabled': false,
};
const settings = existsSync(SETTINGS)
  ? { ...DEFAULTS, ...JSON.parse(readFileSync(SETTINGS, 'utf8')) }
  : { ...DEFAULTS };
const persist = () => {
  writeFileSync(SETTINGS, JSON.stringify(settings, null, 2));
};
persist();

// ---------- fake vscode ----------
let intake = null; // the host's own webview message handler
const frames = [];
const disposable = { dispose() {} };
const webview = {
  html: '',
  postMessage(msg) {
    frames.push(msg);
    return Promise.resolve(true);
  },
  onDidReceiveMessage(fn) {
    intake = fn;
    return disposable;
  },
  asWebviewUri: uri => `/asset${uri.path ?? uri.fsPath ?? ''}`,
  cspSource: "'self'",
};
const registry = new Map();
const vscode = {
  commands: {
    registerCommand(name, fn) {
      registry.set(name, fn);
      return disposable;
    },
    executeCommand() {},
  },
  window: {
    createOutputChannel: () => ({
      appendLine: line => {
        console.error(`[host] ${line}`);
      },
      clear() {},
      show() {},
      dispose() {},
    }),
    createWebviewPanel: () => ({ webview, reveal() {}, onDidDispose: () => disposable }),
    registerWebviewViewProvider: () => disposable,
    showInformationMessage: () => undefined,
    showWarningMessage: () => undefined,
    showErrorMessage: () => undefined,
    showOpenDialog: () => Promise.resolve(undefined),
    activeTextEditor: undefined,
    onDidChangeTextEditorSelection: () => disposable,
    onDidChangeActiveTextEditor: () => disposable,
  },
  workspace: {
    getConfiguration: () => ({
      get(key, dflt) {
        return key in settings ? settings[key] : dflt;
      },
      inspect(key) {
        return key in settings ? { globalValue: settings[key] } : {};
      },
      update(key, value) {
        settings[key] = value;
        persist();
        return Promise.resolve();
      },
    }),
    get workspaceFolders() {
      return [{ uri: { fsPath: ROOT } }];
    },
    onDidChangeConfiguration: () => disposable,
  },
  ConfigurationTarget: { Global: 1, Workspace: 2, WorkspaceFolder: 3 },
  Uri: {
    joinPath: (...parts) => ({
      path: `/${parts.map(p => (typeof p === 'string' ? p : (p.path ?? p.fsPath ?? ''))).join('/')}`.replace(
        /\/+/g,
        '/',
      ),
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
const ext = requireLocal(resolve(HERE, 'dist', 'extension.cjs'));
const state = new Map();
ext.activate({
  extensionUri: { fsPath: HERE },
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
registry.get('progress-harness.openPanel')?.();

// ---------- serve the built webview, relay its intents into the real host ----------
const MIME = { '.js': 'text/javascript', '.css': 'text/css', '.map': 'application/json' };
const SHELL = `<!doctype html>
<html><head><meta charset="utf-8"><link rel="stylesheet" href="/web/progress-harness.css"></head>
<body class="bg-zinc-950 text-zinc-100"><div id="app"></div>
<script>
  const queue = [];
  window.acquireVsCodeApi = () => ({ postMessage: (m) => fetch('/intent', { method: 'POST', body: JSON.stringify(m) }) });
  let seen = -1;
  async function pump() {
    try {
      const r = await fetch('/snapshot?since=' + seen);
      const j = await r.json();
      if (j.index > seen) { seen = j.index; window.postMessage(j.frame, '*'); }
    } catch {}
    setTimeout(pump, 300);
  }
  pump();
</script>
<script src="/web/main.js"></script>
</body></html>`;

const latest = () => {
  for (let i = frames.length - 1; i >= 0; i--)
    if (frames[i]?.type === 'snapshot') return { index: i, frame: frames[i] };
  return { index: -1, frame: null };
};

createServer((req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  if (req.method === 'POST' && url.pathname === '/intent') {
    let body = '';
    req.on('data', d => {
      body += String(d);
    });
    req.on('end', () => {
      try {
        intake?.(JSON.parse(body));
      } catch (err) {
        console.error('[effort-smoke] intent failed:', err);
      }
      res.writeHead(204).end();
    });
    return;
  }
  if (url.pathname === '/snapshot') {
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(latest()));
    return;
  }
  if (url.pathname === '/state') {
    res.writeHead(200, { 'content-type': 'application/json' }).end(readFileSync(SETTINGS, 'utf8'));
    return;
  }
  if (url.pathname.startsWith('/web/')) {
    const file = resolve(HERE, 'dist', url.pathname.slice(1));
    if (!existsSync(file)) return void res.writeHead(404).end();
    res
      .writeHead(200, { 'content-type': MIME[extname(file)] ?? 'application/octet-stream' })
      .end(readFileSync(file));
    return;
  }
  res.writeHead(200, { 'content-type': 'text/html' }).end(SHELL);
}).listen(PORT, '127.0.0.1', () => {
  const wait = setInterval(() => {
    if (latest().index >= 0) {
      clearInterval(wait);
      console.log(`READY http://127.0.0.1:${PORT}`);
    }
  }, 200);
});
