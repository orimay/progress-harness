#!/usr/bin/env node
// oxlint-disable no-empty-function, typescript/no-unsafe-argument, typescript/no-unsafe-assignment, typescript/no-unsafe-call, typescript/no-unsafe-member-access, typescript/no-unsafe-return, typescript/restrict-plus-operands -- see below
// A dev-only .mjs script: it imports the BUILT bundle and drives it through a hand-made
// `vscode` stub, so every value here is `any` to the type-aware rules and every stub method
// is an empty noop on purpose. There are no types at this boundary to check against.
/**
 * Launch a throwaway VS Code development host with the progress-harness extension loaded,
 * open the Board view, and print its current content via Chrome DevTools Protocol.
 *
 * Usage:
 *     ~/.vite-plus/bin/node scripts/watch-board.mjs [--workspace /tmp/ph-workspace] [--port 9345]
 *
 * Exits 0 with the Board's text content printed to stdout when successful.
 * Exits 1 on any error (port already taken, VS Code launch failure, Board not found, etc).
 *
 * This script encapsulates the working recipe discovered through thirteen documented traps:
 * see AGENTS.md § "Watching the Board live" for the full story.
 */
import { execFileSync, execSync, spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CODE_APP, editorLaunchArgs, makeIsolatedProfile } from './editor-launch.mjs';

// Global `fetch` arrived in Node 18 and global `WebSocket` in Node 22. Without them the readiness
// probe throws every second and the run only fails at the launch timeout, so refuse up front.
const NODE_MAJOR = Number(process.versions.node.split('.')[0]);
if (NODE_MAJOR < 22) {
  console.error(
    `FAIL: watch-board needs Node 22 or newer (global fetch and WebSocket); this is Node ${process.versions.node} at ${process.execPath}`,
  );
  process.exit(1);
}

const HERE = resolve(fileURLToPath(new URL('..', import.meta.url)));
const arg = (name, dflt) => {
  const i = process.argv.indexOf(`--${name}`);
  if (i > 0) return process.argv[i + 1];
  const joined = process.argv.find(a => a.startsWith(`--${name}=`));
  return joined === undefined ? dflt : joined.slice(name.length + 3);
};

/** A workspace this script made itself is torn down on exit; one passed in is left alone. */
const OWN_WORKSPACE = arg('workspace') === undefined;
const WORKSPACE = arg('workspace', mkdtempSync(resolve(tmpdir(), 'ph-ws-')));
const DEBUG_PORT = Number(arg('port', '9345'));
// Own profile and own extensions dir: the user's editor, extensions and accounts stay untouched
const { userDataDir: USER_DATA, extensionsDir: EXTENSIONS } = makeIsolatedProfile();

// Trap 10: Check port is free before launching
try {
  execSync(`curl -s -m 1 http://127.0.0.1:${DEBUG_PORT}/json/version`, { stdio: 'ignore' });
  console.error(`FAIL: port ${DEBUG_PORT} already in use`);
  process.exit(1);
} catch {
  // Port is free, continue
}

// The tracker daemon of a passed-in workspace may already be running; cleanup leaves that one alone
const portFile = resolve(WORKSPACE, '.guide', 'port');
const readPort = () => (existsSync(portFile) ? readFileSync(portFile, 'utf8').trim() : undefined);
const priorPort = OWN_WORKSPACE ? undefined : readPort();

// A workspace whose daemon is listening is one a live harness serves: a dev host there runs a second
// extension against that tracker, and a check doing so took the live harness down (2026-10-02 04:39).
// Refuse it before launching or seeding anything.
if (priorPort !== undefined) {
  let listening = false;
  try {
    listening =
      execFileSync('lsof', ['-ti', `tcp:${priorPort}`, '-sTCP:LISTEN'], {
        encoding: 'utf8',
      }).trim() !== '';
  } catch {
    // No daemon listening
  }
  if (listening) {
    console.error(
      `FAIL: ${WORKSPACE} is served by a live tracker daemon (port ${priorPort}); run without --workspace for a temporary one`,
    );
    process.exit(1);
  }
}

// Trap 11+12: Seed workspace with fake profile to avoid real agent spawns
// A passed-in workspace gets back exactly what it held before: the seeded file is removed, or the
// user's own settings are restored, on every exit path.
const settingsDir = resolve(WORKSPACE, '.vscode');
const settingsFile = resolve(settingsDir, 'settings.json');
const hadSettingsDir = existsSync(settingsDir);
const priorSettings = existsSync(settingsFile) ? readFileSync(settingsFile) : undefined;
execSync(`mkdir -p "${settingsDir}"`);
const settings = {
  'progressHarness.profiles': [{ name: 'fake', backend: 'opencode', models: ['fake-model'] }],
  'progressHarness.roles': [
    { role: 'task', profile: 'fake' },
    { role: 'triage', profile: 'fake' },
  ],
  'progressHarness.opencodeBin': '/usr/bin/false',
};
writeFileSync(settingsFile, JSON.stringify(settings, null, 2));

// Trap 2: Must unset ELECTRON_RUN_AS_NODE or VS Code complains about --user-data-dir
const args = editorLaunchArgs({
  userDataDir: USER_DATA,
  extensionsDir: EXTENSIONS,
  debugPort: DEBUG_PORT,
  devPath: HERE,
  workspace: WORKSPACE,
});

// `open -g -j -n` starts a new, hidden instance without bringing it to the foreground, so the user's editor
// keeps focus for the whole run
console.error('[watch-board] launching VS Code...');
spawn('open', ['-g', '-j', '-n', '-a', CODE_APP, '--args', ...args], {
  env: { ...process.env, ELECTRON_RUN_AS_NODE: undefined },
  stdio: 'ignore',
  detached: false,
});

// Cleanup: SIGTERM VS Code, then SIGTERM the leftover surreal daemon
const cleanup = () => {
  console.error('[watch-board] cleaning up...');
  // The dev host takes seconds to quit after SIGTERM (MEASURED 2026-10-02: still listening on the
  // debug port right after exit). Every process of it carries this run's user-data dir, so wait
  // for all of them to go, and SIGKILL whatever is left at the deadline. The bare path, not
  // `--user-data-dir=`: the crashpad handler carries it only as `--database=<dir>/Crashpad`.
  const hostPattern = USER_DATA;
  const hostAlive = () => {
    try {
      execFileSync('pgrep', ['-f', '--', hostPattern], { stdio: 'ignore' });
      return true;
    } catch {
      return false;
    }
  };
  try {
    execFileSync('pkill', ['-TERM', '-f', '--', hostPattern], { stdio: 'ignore' });
  } catch {
    /* nothing running */
  }
  const quitDeadline = Date.now() + 10_000;
  while (hostAlive() && Date.now() < quitDeadline) {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 250);
  }
  try {
    execFileSync('pkill', ['-KILL', '-f', '--', hostPattern], { stdio: 'ignore' });
  } catch {
    /* already gone */
  }

  // Find and kill the surreal daemon this run started. Only the listener: clients of the daemon
  // include any `guide` call in flight, and a daemon that was already serving a passed-in
  // workspace before launch is the user's own.
  const port = readPort();
  if (port !== undefined && port !== priorPort) {
    try {
      const surrealProcs = execFileSync('lsof', ['-ti', `tcp:${port}`, '-sTCP:LISTEN'], {
        encoding: 'utf8',
      }).trim();
      for (const pid of surrealProcs.split('\n').filter(Boolean)) {
        try {
          process.kill(Number(pid), 'SIGTERM');
        } catch {
          /* best effort — the cleanup path never fails the run */
        }
      }
    } catch {
      // No daemon listening
    }
  }

  // The port-file lookup above misses a daemon that had not written `.guide/port` yet (MEASURED
  // 2026-09-26: `surreal start` processes serving `ph-ws-*` dirs, days old). The daemon's command
  // line carries its store path, so an own workspace's daemon is stopped by that too.
  if (OWN_WORKSPACE) {
    try {
      execFileSync('pkill', ['-f', `surrealkv:${WORKSPACE}`]);
    } catch {
      /* nothing left to stop */
    }
  }

  if (!OWN_WORKSPACE) {
    try {
      if (priorSettings === undefined) {
        rmSync(hadSettingsDir ? settingsFile : settingsDir, { recursive: true, force: true });
      } else {
        writeFileSync(settingsFile, priorSettings);
      }
    } catch {
      /* best effort — the cleanup path never fails the run */
    }
  }

  // Clean up temp directories
  for (const dir of OWN_WORKSPACE ? [USER_DATA, EXTENSIONS, WORKSPACE] : [USER_DATA, EXTENSIONS]) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      /* best effort — the cleanup path never fails the run */
    }
  }
};

// Every failure after launch goes through here, so a failed run never leaves VS Code running
const fail = (...msg) => {
  console.error('FAIL:', ...msg);
  cleanup();
  process.exit(1);
};
process.on('SIGINT', () => {
  fail('interrupted');
});
process.on('SIGTERM', () => {
  fail('terminated');
});

// Wait for VS Code to be ready (~25s in practice, allow 40s)
const LAUNCH_TIMEOUT = 40_000;
const launchDeadline = Date.now() + LAUNCH_TIMEOUT;

async function waitForReady() {
  while (Date.now() < launchDeadline) {
    try {
      const res = await fetch(`http://127.0.0.1:${DEBUG_PORT}/json/version`);
      if (res.ok) {
        // Trap 10: Verify this is the Extension Development Host, not some other process
        const list = await fetch(`http://127.0.0.1:${DEBUG_PORT}/json/list`).then(r => r.json());
        const host = list.find(t => t.title?.includes('[Extension Development Host]'));
        if (host) {
          console.error('[watch-board] VS Code ready');
          return list;
        }
      }
    } catch {
      // Not ready yet
    }
    await new Promise(r => setTimeout(r, 1000));
  }
  fail('VS Code did not become ready within timeout');
}

const targetList = await waitForReady();

// Open the Board: activation is lazy, so manually click the activity bar item
const workbench = targetList.find(
  t => t.type === 'page' && t.title?.includes('[Extension Development Host]'),
);
if (!workbench) {
  fail('no workbench target found');
}

console.error('[watch-board] opening Board via CDP...');

// Simple CDP client using Node 22's global WebSocket
async function cdpEval(wsUrl, expression) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    let msgId = 1;
    const pending = new Map();

    ws.onmessage = event => {
      const msg = JSON.parse(event.data);
      if (msg.id && pending.has(msg.id)) {
        const { resolve: res, reject: rej } = pending.get(msg.id);
        pending.delete(msg.id);
        if (msg.error) {
          rej(new Error(msg.error.message));
        } else {
          res(msg.result);
        }
      }
    };

    ws.onerror = err => {
      reject(err instanceof Error ? err : new Error('websocket error'));
    };

    ws.onopen = () => {
      const send = (method, params = {}) => {
        const id = msgId++;
        return new Promise((res, rej) => {
          pending.set(id, { resolve: res, reject: rej });
          ws.send(JSON.stringify({ id, method, params }));
        });
      };

      // A JS `.click()` needs no window focus, so the dev host is never brought to the front
      send('Runtime.enable')
        // Trap 13: Use `var` or IIFE to avoid global scope pollution across calls
        .then(() =>
          send('Runtime.evaluate', {
            expression: `(function() { ${expression} })()`,
            returnByValue: true,
          }),
        )
        // Runtime.evaluate answers `{ result: RemoteObject, exceptionDetails? }`: unwrap to the value
        .then(({ result, exceptionDetails }) => {
          ws.close();
          if (exceptionDetails) {
            reject(new Error(exceptionDetails.exception?.description ?? exceptionDetails.text));
          } else {
            resolve(result.value);
          }
        })
        .catch(reject);
    };
  });
}

// Click the Progress activity bar item to open the Board view. The item appears only once the
// extension registers its view container, so poll for it instead of guessing a delay.
const clickScript = `
  const items = [...document.querySelectorAll('.activitybar [aria-label]')];
  const progressItem = items.find(e => /progress/i.test(e.getAttribute('aria-label')));
  if (progressItem) {
    progressItem.click();
    return 'clicked';
  }
  return 'not found among: ' + items.map(e => e.getAttribute('aria-label')).join(', ');
`;

const CLICK_TIMEOUT = 20_000;
const clickDeadline = Date.now() + CLICK_TIMEOUT;
let clickResult;
while (Date.now() < clickDeadline) {
  try {
    clickResult = await cdpEval(workbench.webSocketDebuggerUrl, clickScript);
  } catch (err) {
    fail('could not click Progress item:', err.message);
  }
  if (clickResult === 'clicked') break;
  await new Promise(r => setTimeout(r, 500));
}
if (clickResult !== 'clicked') {
  fail('Progress activity bar item', clickResult);
}

// Trap 7: The Board webview shows up as its own target AFTER the view is opened
// Wait for it to appear (usually <5s, allow 15s)
console.error('[watch-board] waiting for Board webview...');
const BOARD_TIMEOUT = 15_000;
const boardDeadline = Date.now() + BOARD_TIMEOUT;
let boardTarget = null;

while (Date.now() < boardDeadline) {
  try {
    const list = await fetch(`http://127.0.0.1:${DEBUG_PORT}/json/list`).then(r => r.json());
    // Only an `iframe` target is the webview document: a `vscode-webview://` URL also matches the
    // webview's `service_worker`, which has no DOM to read.
    boardTarget = list.find(t => t.type === 'iframe' && t.url?.startsWith('vscode-webview://'));
    if (boardTarget) break;
  } catch {
    // Not ready yet
  }
  await new Promise(r => setTimeout(r, 500));
}

if (!boardTarget) {
  fail('Board webview did not appear within timeout');
}

// Note 1: The Board may show "offline / no profiles" for the first few seconds while the daemon starts.
// Wait a bit to let it stabilize.
console.error('[watch-board] waiting for daemon to initialize...');
await new Promise(r => setTimeout(r, 10_000));

// Trap 7: The Board's content sits in a nested same-origin iframe
// Trap 1: screencapture won't work (no Screen Recording permission), use DOM read instead
const readBoardScript = `
  const iframe = document.querySelector('iframe');
  if (!iframe || !iframe.contentDocument || !iframe.contentDocument.body) {
    return '';
  }
  return iframe.contentDocument.body.innerText;
`;

// The webview target exists before the Board has painted, and an early read returns empty text.
// Poll until the Board shows text, and fail if it never does.
console.error('[watch-board] reading Board content...');
const PAINT_TIMEOUT = 20_000;
const paintDeadline = Date.now() + PAINT_TIMEOUT;
let boardText = '';
let readError;
while (Date.now() < paintDeadline) {
  try {
    boardText = await cdpEval(boardTarget.webSocketDebuggerUrl, readBoardScript);
    readError = undefined;
  } catch (err) {
    readError = err.message;
  }
  if (boardText?.trim()) break;
  await new Promise(r => setTimeout(r, 500));
}
if (!boardText?.trim()) {
  fail(`Board did not paint within ${PAINT_TIMEOUT / 1000}s:`, readError ?? 'empty text');
}

// Print the Board content
console.log('\n=== BOARD CONTENT ===');
console.log(boardText);
console.log('=== END BOARD CONTENT ===\n');

cleanup();
process.exit(0);
