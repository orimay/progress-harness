#!/usr/bin/env node
/**
 * Watchdog OUTSIDE VS Code: alerts when a window's harness is dead and VS Code has stopped
 * restarting it.
 *
 * Every extension host stamps `<state dir>/heartbeats/<instance>.json` every 30s and removes it on
 * a clean shutdown (`src/extension/host-heartbeat.ts`). Per editor process and workspace, this
 * looks at the newest heartbeat:
 *   · editor process gone → the window or app was closed; its files are dropped, no alert.
 *   · newest heartbeat older than --stale-ms while the editor is alive → the host is dead or hung.
 *     A macOS notification and a stdout line say so, then the stale files are removed so the
 *     same death alerts once.
 *   · older files behind a fresh one (VS Code restarted the host) are dropped, no alert.
 *
 * Usage:
 *     node scripts/harness-watchdog.mjs [--once] [--stale-ms 180000] [--interval-ms 60000]
 *                                       [--dir <heartbeats dir>] [--no-notify]
 *     node scripts/harness-watchdog.mjs --install    # launchd agent running --once every minute
 *     node scripts/harness-watchdog.mjs --uninstall
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const arg = (name, dflt) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : dflt;
};
const flag = name => process.argv.includes(`--${name}`);

const DIR = arg(
  'dir',
  join(process.env.PROGRESS_HARNESS_STATE_DIR || join(tmpdir(), 'progress-harness'), 'heartbeats'),
);
const STALE_MS = Number(arg('stale-ms', 180_000));
const INTERVAL_MS = Number(arg('interval-ms', 60_000));
const NOTIFY = !flag('no-notify');

const LABEL = 'local.progress-harness.watchdog';
const PLIST = join(homedir(), 'Library', 'LaunchAgents', `${LABEL}.plist`);
const LOG = join(homedir(), 'Library', 'Logs', 'progress-harness-watchdog.log');

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === 'EPERM';
  }
}

function readBeats() {
  let names;
  try {
    names = readdirSync(DIR).filter(n => n.endsWith('.json'));
  } catch {
    return [];
  }
  return names.flatMap(name => {
    const file = join(DIR, name);
    try {
      return [{ ...JSON.parse(readFileSync(file, 'utf8')), file }];
    } catch {
      return [];
    }
  });
}

function notify(text) {
  if (!NOTIFY) return;
  try {
    execFileSync('osascript', [
      '-e',
      `display notification ${JSON.stringify(text)} with title "Progress harness is down" sound name "Basso"`,
    ]);
  } catch (e) {
    console.error(`[watchdog] notification failed: ${e.message}`);
  }
}

function sweep(now = Date.now()) {
  const windows = new Map();
  for (const beat of readBeats()) {
    const key = `${beat.editor}\0${beat.workspace}`;
    windows.set(key, [...(windows.get(key) ?? []), beat]);
  }
  for (const beats of windows.values()) {
    beats.sort((a, b) => b.at - a.at);
    const [newest, ...older] = beats;
    if (!alive(newest.editor)) {
      for (const b of beats) rmSync(b.file, { force: true });
      continue;
    }
    for (const b of older) rmSync(b.file, { force: true });
    const age = now - newest.at;
    if (age < STALE_MS) continue;
    const mins = Math.round(age / 60_000);
    const text = `No heartbeat from the harness in ${newest.workspace} for ${mins} min (host pid ${newest.host}, editor pid ${newest.editor} still running). Run "Developer: Reload Window" in that window.`;
    console.log(`${new Date(now).toISOString()} ALERT ${text}`);
    notify(text);
    rmSync(newest.file, { force: true });
  }
}

function install() {
  // The dir is resolved here: a launchd agent's TMPDIR need not be the one the extension sees.
  const script = fileURLToPath(import.meta.url);
  const plist = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${LABEL}</string>
  <key>ProgramArguments</key>
  <array><string>${process.execPath}</string><string>${script}</string><string>--once</string><string>--dir</string><string>${DIR}</string></array>
  <key>StartInterval</key><integer>60</integer>
  <key>StandardOutPath</key><string>${LOG}</string>
  <key>StandardErrorPath</key><string>${LOG}</string>
</dict>
</plist>
`;
  mkdirSync(join(homedir(), 'Library', 'LaunchAgents'), { recursive: true });
  writeFileSync(PLIST, plist);
  const domain = `gui/${process.getuid()}`;
  try {
    execFileSync('launchctl', ['bootout', domain, PLIST], { stdio: 'ignore' });
  } catch {
    // not loaded yet
  }
  execFileSync('launchctl', ['bootstrap', domain, PLIST]);
  console.log(`installed ${PLIST}; runs every 60s, logs to ${LOG}`);
}

function uninstall() {
  try {
    execFileSync('launchctl', ['bootout', `gui/${process.getuid()}`, PLIST], { stdio: 'ignore' });
  } catch {
    // not loaded
  }
  rmSync(PLIST, { force: true });
  console.log(`removed ${PLIST}`);
}

if (flag('install')) install();
else if (flag('uninstall')) uninstall();
else if (flag('once')) sweep();
else {
  console.error(`[watchdog] watching ${DIR}: alert after ${STALE_MS / 1000}s without a heartbeat`);
  sweep();
  setInterval(sweep, INTERVAL_MS);
}
