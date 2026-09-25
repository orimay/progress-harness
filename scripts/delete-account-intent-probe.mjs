// oxlint-disable no-empty-function, typescript/no-unsafe-argument, typescript/no-unsafe-assignment, typescript/no-unsafe-call, typescript/no-unsafe-member-access, typescript/no-unsafe-return -- see below
// A dev-only .mjs script: it imports the BUILT bundle and drives it through a hand-made
// `vscode` stub, so every value here is `any` to the type-aware rules and every stub method
// is an empty noop on purpose. There are no types at this boundary to check against.
/**
 * End-to-end probe of the Profiles panel's `removeClaudeAccount` intent against the BUILT bundle.
 *
 * WHY THIS AND NOT A UNIT TEST: the handler lives in `src/extension/index.ts`, which imports
 * `vscode` — and `vitest.config.ts` says in so many words that the modules importing it are not
 * testable in that suite. So the delete could only ever be read from source, which is exactly what
 * a stale bundle defeats. This drives `dist/extension.cjs` itself: it stubs `vscode`, activates the
 * extension, opens the board view the Profiles panel lives in, and delivers real intents through
 * the webview message listener the host registered.
 *
 * WHAT IT PROVES, in the order it proves it:
 *   1. the scan LISTS two added accounts — one signed in, one nobody has signed in yet;
 *   2. `useAccount` + `setRoleBinding` bind the signed-in one, so the delete has a profile and a
 *      role binding to take with it;
 *   3. a DISMISSED confirmation deletes nothing — the directory is still there;
 *   4. a confirmed delete removes the config directory from disk, and a REOPENED board view (a
 *      fresh reader, which is a rescan) no longer lists the account, nor a profile for it, nor a
 *      role bound to it;
 *   5. `buildAssignments()` — the host's own answer to "what would a worker spawn as" — no longer
 *      names the deleted directory, so the account cannot be spawned any more;
 *   6. the never-signed-in account deletes the same way;
 *   7. the built-in account (`claude:default`) is REFUSED, with `~/.claude` and `~/.claude.json`
 *      untouched. Its row carries no config directory of its own, which is the exact condition
 *      `AccountRow.vue` gates the Delete button on, so the panel offers no button either.
 *
 * ISOLATION: `claudeAccountsRoot()` is `join(homedir(), '.claude-accounts')` with no override, and
 * this probe DELETES directories under it. Node's `os.homedir()` reads `$HOME` on POSIX, so HOME is
 * pointed at a throwaway directory BEFORE the bundle is loaded and the real accounts are never in
 * reach. A stub `claude` first on PATH answers `auth status --json` (the host really runs it, once
 * per account) and writes down the argv and `CLAUDE_CONFIG_DIR` of anything else it is asked to do.
 *
 * Usage: node scripts/delete-account-intent-probe.mjs
 * Exits 0 when every step above holds.
 */
import './isolate-host-state.mjs';
import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import Module, { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = resolve(fileURLToPath(new URL('..', import.meta.url)));
const bundle = join(here, 'dist', 'extension.cjs');

const REAL_HOME = process.env.HOME ?? '';
const HOME = mkdtempSync(join(tmpdir(), 'ph-delete-home-'));
process.env.HOME = HOME;
// The daemon looks for `~/.surrealdb/surreal` and RUNS THE INSTALLER when it is missing — a
// throwaway HOME would send this probe to the network for a binary it never uses. Lend it the one
// already on this machine instead.
if (REAL_HOME && existsSync(join(REAL_HOME, '.surrealdb', 'surreal'))) {
  mkdirSync(join(HOME, '.surrealdb'), { recursive: true });
  symlinkSync(join(REAL_HOME, '.surrealdb', 'surreal'), join(HOME, '.surrealdb', 'surreal'));
}
// A project root with no `.guide/` in it: `buildSnapshot` skips the tracker read entirely for such
// a root, so this probe paints boards without starting a daemon anywhere.
const ROOT = mkdtempSync(join(tmpdir(), 'ph-delete-root-'));
process.env.GUIDE_DB_DIR = ROOT;

const ACCOUNTS_ROOT = join(HOME, '.claude-accounts');
const WORK_DIR = join(ACCOUNTS_ROOT, 'work');
const SPARE_DIR = join(ACCOUNTS_ROOT, 'spare');

/** A board paint can still start a tracker daemon on ROOT (MEASURED 2026-09-26: seven `surreal
 *  start` processes serving `ph-delete-root-*` dirs, days old). Its command line carries ROOT, so
 *  every exit stops it — SIGTERM, which is `pkill`'s default. */
const stopDaemons = () => {
  try {
    execFileSync('pkill', ['-f', ROOT]);
  } catch {
    /* nothing left to stop */
  }
};
process.on('exit', stopDaemons);

const fail = (why, extra) => {
  console.error(`FAIL: ${why}`);
  if (extra !== undefined) console.error(JSON.stringify(extra, null, 2));
  process.exit(1);
};
const step = line => {
  console.error(`[probe] ${line}`);
};

/* ── the machine this probe pretends to be ───────────────────────────────────────────────── */

mkdirSync(WORK_DIR, { recursive: true });
mkdirSync(SPARE_DIR, { recursive: true });
// A signed-in added account: identity where a `CLAUDE_CONFIG_DIR=<dir>` sign-in writes it, plus a
// second file, so "the directory went" is not the same claim as "one json went".
writeFileSync(
  join(WORK_DIR, '.claude.json'),
  JSON.stringify({
    oauthAccount: { emailAddress: 'work@probe.example', organizationName: 'Probe Inc' },
  }),
);
mkdirSync(join(WORK_DIR, 'projects'), { recursive: true });
writeFileSync(
  join(WORK_DIR, 'projects', 'session.json'),
  '{"probe":"a session under the account"}',
);
// The built-in account: the CLI's own config directory, and its json BESIDE it, which is where the
// default account keeps its identity (the added ones keep theirs inside).
mkdirSync(join(HOME, '.claude'), { recursive: true });
writeFileSync(
  join(HOME, '.claude.json'),
  JSON.stringify({ oauthAccount: { emailAddress: 'personal@probe.example' } }),
);

const BIN_DIR = join(HOME, 'bin');
mkdirSync(BIN_DIR, { recursive: true });
const SPAWN_LOG = join(HOME, 'claude-spawns.txt');
writeFileSync(
  join(BIN_DIR, 'claude'),
  [
    '#!/bin/sh',
    // EVERY invocation is written down first — which account it was run as, and with what argv.
    // This is the file the probe reads to say whether the host can still start a process as an
    // account, and it must not miss the one call the host really makes per account.
    `printf '%s\\t%s\\n' "\${CLAUDE_CONFIG_DIR-UNSET}" "$*" >> ${JSON.stringify(SPAWN_LOG)}`,
    // `claude auth status --json` is what the host really asks per account (AuthStatusCache).
    'if [ "$1" = "auth" ] && [ "$2" = "status" ]; then',
    '  printf \'{"loggedIn":true,"email":"probe@example.com","orgName":"Probe Inc"}\'',
    '  exit 0',
    'fi',
    'exit 0',
  ].join('\n'),
);
chmodSync(join(BIN_DIR, 'claude'), 0o755);
process.env.PATH = `${BIN_DIR}:${process.env.PATH ?? ''}`;

/* ── the vscode this probe pretends to be ────────────────────────────────────────────────── */

const hostLog = [];
const say = line => {
  hostLog.push(String(line));
};

/** Settings really change here: `useAccount` and `deleteProfile` write through `update`, and
 *  `loadProfiles`/`loadLaneChains` read back through `get`, so the host's own writes are what the next
 *  assertion reads. */
const settings = new Map(
  Object.entries({
    'activeProfile': '',
    'mcp.enabled': false,
    'profiles': [],
    'projectRoot': ROOT,
    'roles': [],
    // OFF on purpose: a watcher would spawn real worker subprocesses in a throwaway root.
    'watchEnabled': false,
    'workerIdleMs': 600_000,
  }),
);

/** What the next modal confirmation answers. `null` = the user dismissed it. */
let confirmAnswer = null;
/** Every `showWarningMessage` the host raised: `{ message, modal, items }`. */
const warnings = [];

const registry = new Map();
const views = [];

const makeWebview = () => {
  const frames = [];
  const webview = {
    cspSource: 'vscode-resource:',
    html: '',
    asWebviewUri: uri => `vscode-resource:${uri.path ?? uri.fsPath ?? ''}`,
    frames,
    listener: null,
    onDidReceiveMessage(fn) {
      webview.listener = fn;
      return { dispose() {} };
    },
    options: {},
    postMessage(msg) {
      frames.push(msg);
    },
  };
  return webview;
};

const vscode = {
  commands: {
    executeCommand() {},
    registerCommand(name, fn) {
      registry.set(name, fn);
      return { dispose: () => registry.delete(name) };
    },
  },
  ConfigurationTarget: { Global: 1, Workspace: 2, WorkspaceFolder: 3 },
  env: { openExternal: () => Promise.resolve(true) },
  ProgressLocation: { Notification: 15 },
  Uri: {
    joinPath: (...parts) => ({
      path: parts.map(p => (typeof p === 'string' ? p : (p.path ?? p.fsPath ?? ''))).join('/'),
    }),
    parse: value => ({ path: String(value) }),
  },
  ViewColumn: { One: 1 },
  window: {
    activeTextEditor: undefined,
    createOutputChannel: () => ({
      name: 'Progress Harness',
      appendLine: say,
      clear() {},
      dispose() {},
      show() {},
    }),
    createWebviewPanel: () => {
      const webview = makeWebview();
      views.push(webview);
      return { onDidDispose: () => ({ dispose() {} }), reveal() {}, webview };
    },
    registerWebviewViewProvider: (id, provider) => {
      registry.set(`view:${id}`, provider);
      return { dispose() {}, id };
    },
    showErrorMessage: m => {
      say(`ERROR ${m}`);
    },
    showInformationMessage: m => {
      say(`INFO ${m}`);
      return Promise.resolve(undefined);
    },
    showInputBox: () => Promise.resolve(undefined),
    showOpenDialog: () => Promise.resolve(undefined),
    showWarningMessage: (message, ...rest) => {
      const modal = typeof rest[0] === 'object' && rest[0] !== null;
      const items = modal ? rest.slice(1) : rest;
      warnings.push({ items, message: String(message), modal: Boolean(rest[0]?.modal) });
      say(`WARN ${message}`);
      // A modal with buttons is a question; anything else is the host telling, not asking.
      if (!modal || items.length === 0) return Promise.resolve(undefined);
      return Promise.resolve(confirmAnswer ?? undefined);
    },
    withProgress: (_opts, task) => task({ report() {} }, { isCancellationRequested: false }),
  },
  workspace: {
    getConfiguration: () => ({
      get: (key, dflt) => (settings.has(key) ? settings.get(key) : dflt),
      inspect: key => (settings.has(key) ? { globalValue: settings.get(key) } : {}),
      update: (key, value) => {
        settings.set(key, value);
        return Promise.resolve();
      },
    }),
    onDidChangeConfiguration: () => ({ dispose() {} }),
    get workspaceFolders() {
      return [{ uri: { fsPath: ROOT } }];
    },
  },
};

const origLoad = Module._load;
Module._load = function (request, parent, isMain) {
  if (request === 'vscode') return vscode;
  return origLoad.call(this, request, parent, isMain);
};

/* ── drive the real host ─────────────────────────────────────────────────────────────────── */

const requireLocal = createRequire(import.meta.url);
step(`HOME=${HOME}`);
step(`root=${ROOT}`);
const ext = requireLocal(bundle);
const state = new Map();
ext.activate({
  extensionUri: { fsPath: here },
  globalState: { get: (_k, d) => d, update: () => Promise.resolve() },
  subscriptions: [],
  workspaceState: {
    get: (k, d) => state.get(k) ?? d,
    update: (k, v) => {
      state.set(k, v);
      return Promise.resolve();
    },
  },
});

const provider = registry.get('view:progressHarness.board');
if (!provider) fail('the host registered no board view provider');

const sleep = ms => new Promise(r => setTimeout(r, ms));

/** Wait for `read()` to answer something truthy, or give up loudly. */
const waitFor = async (read, why, ms = 20_000) => {
  const deadline = Date.now() + ms;
  for (;;) {
    const got = read();
    if (got) return got;
    if (Date.now() > deadline) fail(`timed out waiting for ${why}`);
    await sleep(100);
  }
};

/**
 * OPEN THE BOARD VIEW AFRESH — which is the rescan this probe asserts on.
 *
 * Frames after the first are PATCHES against what that reader already holds (see `board-frames.ts`),
 * so re-reading the same view would mean re-implementing the patch apply here and asserting on this
 * probe's arithmetic rather than on the host's. A NEW webview is a reader with no baseline, and the
 * host answers one of those with a whole board — exactly what the user gets by closing the Profiles
 * panel and opening it again.
 */
const openBoard = async why => {
  const webview = makeWebview();
  provider.resolveWebviewView({
    onDidDispose: () => ({ dispose() {} }),
    webview,
  });
  if (typeof webview.listener !== 'function')
    fail('the reopened board view got no message listener');
  // The panel's own "look at the disk again" button, so the 5-second config cache cannot answer.
  webview.listener({ type: 'refreshAccounts' });
  const frame = await waitFor(
    () => webview.frames.findLast(f => f?.type === 'snapshot'),
    `a whole board after ${why}`,
  );
  return { listener: msg => webview.listener(msg), snapshot: frame.payload };
};

const accountIds = snapshot => (snapshot.dev?.accounts ?? []).map(a => a.id);
const profileNames = snapshot => (snapshot.dev?.profiles ?? []).map(p => p.name);

/**
 * WHAT THE HOST REALLY STARTED — every `claude` process it spawned, as the stub wrote itself down:
 * one `<CLAUDE_CONFIG_DIR>\t<argv>` line per run. The host asks `claude auth status --json` once per
 * discovered account, so an account that can still be reached shows up here as a really-spawned
 * process carrying its directory, and one that cannot shows up not at all.
 */
const spawns = () =>
  (existsSync(SPAWN_LOG) ? readFileSync(SPAWN_LOG, 'utf8') : '').split('\n').filter(Boolean);

/* 1 ── the scan lists both added accounts */

let board = await openBoard('the board first opened');
step(`accounts: ${accountIds(board.snapshot).join(', ')}`);
for (const id of ['claude:default', 'claude:work', 'claude:spare']) {
  if (!accountIds(board.snapshot).includes(id))
    fail(`the panel does not list ${id}`, board.snapshot.dev?.accounts);
}
const workRow = board.snapshot.dev.accounts.find(a => a.id === 'claude:work');
if (workRow.label !== 'work@probe.example')
  fail('the signed-in added account is not labelled with its email', workRow);
if (workRow.claudeConfigDir !== WORK_DIR)
  fail('the added account row does not name its config directory', workRow);
const defaultRow = board.snapshot.dev.accounts.find(a => a.id === 'claude:default');
if ((defaultRow.claudeConfigDir ?? '') !== '')
  fail(
    'the built-in account claims a config directory of its own — `AccountRow.vue` would offer it a Delete button',
    defaultRow,
  );
step(
  'the panel lists the built-in account and both added ones, and only the added ones carry a config directory',
);

/* 2 ── bind the signed-in added account, so the delete has something to take with it */

// The built-in account is put in use FIRST, so it is the one the delete has to leave standing. It is
// also the task lane's second step: an emptied lane is left unrun (`assignments.ts`), so the fallback
// the confirmation promises is the next step moving up.
board.listener({ type: 'useAccount', accountId: 'claude:default' });
await waitFor(
  () => (settings.get('profiles') ?? []).some(p => p.name === 'claude:default'),
  'the profile the panel stores for the built-in account',
);
board.listener({ type: 'useAccount', accountId: 'claude:work' });
await waitFor(
  () => (settings.get('profiles') ?? []).some(p => p.name === 'claude:work'),
  'the profile the panel stores for the account',
);
/** Every lane step that names `profile`, as the host last wrote `laneChains`. */
const stepsNaming = profile =>
  (settings.get('laneChains') ?? []).flatMap(c =>
    c.steps.filter(st => st.profile === profile).map(st => ({ role: c.role, ...st })),
  );
board.listener({
  type: 'setLaneStep',
  role: 'task',
  index: 0,
  profile: 'claude:work',
  model: 'claude-sonnet-5',
});
await waitFor(
  () => stepsNaming('claude:work').some(st => st.role === 'task'),
  'the task lane step onto the account',
);
board.listener({
  type: 'setLaneStep',
  role: 'task',
  index: 1,
  profile: 'claude:default',
  model: 'claude-sonnet-5',
});
await waitFor(
  () => stepsNaming('claude:default').some(st => st.role === 'task'),
  'the task lane fallback step onto the built-in account',
);
const boundAssignment = ext.buildAssignments().task;
if (boundAssignment?.profile?.claudeConfigDir !== WORK_DIR)
  fail(
    'a task worker would not have spawned as the added account in the first place',
    boundAssignment,
  );
step(
  `bound: a task worker would spawn with CLAUDE_CONFIG_DIR=${boundAssignment.profile.claudeConfigDir}`,
);
// AND THE ACCOUNT REALLY IS REACHABLE RIGHT NOW: the host starts `claude auth status --json` once
// per discovered account, and the stub wrote down the environment it was handed. This line is a
// process the host really spawned as the account about to be deleted.
const ranAsWork = await waitFor(
  () => spawns().find(l => l.startsWith(`${WORK_DIR}\t`)),
  'a claude process really started by the host as the added account',
);
step(`really spawned: ${ranAsWork.replace('\t', ' → claude ')}`);

/* 3 ── a dismissed confirmation deletes nothing */

confirmAnswer = null;
warnings.length = 0;
board.listener({ type: 'removeClaudeAccount', accountId: 'claude:work' });
await waitFor(() => warnings.some(w => w.modal), 'the confirmation the host asks before deleting');
await sleep(500);
const asked = warnings.find(w => w.modal);
if (!asked.message.includes('work@probe.example'))
  fail('the confirmation does not name the account being deleted', asked);
if (!existsSync(WORK_DIR))
  fail('the config directory was deleted even though the confirmation was DISMISSED');
if (!(settings.get('profiles') ?? []).some(p => p.name === 'claude:work'))
  fail('the profile was dropped even though the confirmation was DISMISSED');
step(`dismissed: still on disk — ${readdirSync(ACCOUNTS_ROOT).join(', ')}`);

/* 4 ── a confirmed delete removes the directory, the row, the profile and the binding */

const spawnsBeforeDelete = spawns().length;
confirmAnswer = 'Delete account';
board.listener({ type: 'removeClaudeAccount', accountId: 'claude:work' });
await waitFor(() => !existsSync(WORK_DIR), 'the config directory to be removed from disk');
step(`deleted: ${ACCOUNTS_ROOT} now holds [${readdirSync(ACCOUNTS_ROOT).join(', ')}]`);

board = await openBoard('the account was deleted');
if (accountIds(board.snapshot).includes('claude:work'))
  fail('a rescan still lists the deleted account', board.snapshot.dev.accounts);
if (profileNames(board.snapshot).includes('claude:work'))
  fail('the profile bound to the deleted account survived', board.snapshot.dev.profiles);
if (stepsNaming('claude:work').length > 0)
  fail('a lane step still names the deleted account', settings.get('laneChains'));
step('rescan: no row, no profile, no lane step for the deleted account');

/* 5 ── and it can no longer be spawned */

// `buildAssignments()` is the host's own answer to "what would each lane spawn as" — the very
// input `workerCommand` turns into an argv and a `CLAUDE_CONFIG_DIR`. Nothing it names may be the
// directory that is gone.
const assignments = ext.buildAssignments();
for (const [role, assignment] of Object.entries(assignments)) {
  const dir = assignment?.profile?.claudeConfigDir ?? '';
  if (dir === WORK_DIR)
    fail(`the ${role} lane would still spawn as the deleted account`, assignment);
}
const taskAfter = assignments.task;
if (taskAfter?.profile?.name !== 'claude:default')
  fail(
    'the task lane did not fall back to the built-in account the confirmation promised it would',
    taskAfter ?? assignments,
  );
step(
  `buildAssignments(): the task lane fell back to ${taskAfter.profile.name} (CLAUDE_CONFIG_DIR=${taskAfter.profile.claudeConfigDir ?? 'unset'})`,
);
// A guard rather than the main claim: the host caches each account's auth answer for a minute, so
// this says no run started as the deleted account AFTER it went, not that a minute of silence was
// waited out. The claim that it cannot be spawned rests on the three lines above — no directory,
// no profile, no assignment.
const afterDelete = spawns().slice(spawnsBeforeDelete);
if (afterDelete.some(l => l.startsWith(`${WORK_DIR}\t`)))
  fail('a claude process was really started as the deleted account', afterDelete);

/* 6 ── the never-signed-in account deletes the same way */

confirmAnswer = 'Delete account';
board.listener({ type: 'removeClaudeAccount', accountId: 'claude:spare' });
await waitFor(() => !existsSync(SPARE_DIR), 'the never-signed-in account directory to be removed');
board = await openBoard('the never-signed-in account was deleted');
if (accountIds(board.snapshot).includes('claude:spare'))
  fail('a rescan still lists the deleted never-signed-in account', board.snapshot.dev.accounts);
step(
  `deleted the never-signed-in account too: ${ACCOUNTS_ROOT} now holds [${readdirSync(ACCOUNTS_ROOT).join(', ')}]`,
);

/* 7 ── the built-in account is refused */

warnings.length = 0;
confirmAnswer = 'Delete account'; // even with a yes waiting, it must never be asked
board.listener({ type: 'removeClaudeAccount', accountId: 'claude:default' });
await waitFor(
  () => warnings.find(w => !w.modal && w.message.includes('claude:default')),
  'the refusal for the built-in account',
);
if (warnings.some(w => w.modal)) fail('the host offered to delete the built-in account', warnings);
if (!existsSync(join(HOME, '.claude')) || !existsSync(join(HOME, '.claude.json')))
  fail('the built-in account’s own config was touched');
board = await openBoard('the built-in account was refused');
if (!accountIds(board.snapshot).includes('claude:default'))
  fail('the built-in account row disappeared', board.snapshot.dev.accounts);
step('the built-in account is refused, its config is untouched, and its row is still there');

await ext.deactivate?.();
console.error('--- the host log ---');
console.error(hostLog.filter(l => /account/i.test(l)).join('\n'));
console.error(
  'PASS: the Profiles panel deleted both added accounts — directory, row, profile, lane step and spawnability — and refused the built-in one',
);
process.exit(0);
