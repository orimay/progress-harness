import { execFileSync } from 'child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { describe, expect, it } from 'vitest';
import { startHeartbeat } from './host-heartbeat.ts';

const SCRIPT = join(__dirname, '..', '..', 'scripts', 'harness-watchdog.mjs');
/** A pid nothing runs as: far above macOS and Linux pid limits. */
const DEAD_PID = 99_999_999;

function beat(dir: string, instance: string, editor: number, ageMs: number, workspace = '/w') {
  writeFileSync(
    join(dir, `${instance}.json`),
    JSON.stringify({ instance, host: DEAD_PID, editor, workspace, at: Date.now() - ageMs }),
  );
}

function watchdog(dir: string): string {
  return execFileSync(process.execPath, [SCRIPT, '--once', '--no-notify', '--dir', dir], { encoding: 'utf8' });
}

describe('host heartbeat', () => {
  it('stamps a file naming this host and its parent, and removes it on stop', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ph-beat-'));
    const stop = startHeartbeat(dir, 'hx', '/ws');
    await new Promise(resolve => setImmediate(resolve));
    const written = JSON.parse(readFileSync(join(dir, 'hx.json'), 'utf8'));
    expect(written).toMatchObject({ instance: 'hx', host: process.pid, editor: process.ppid, workspace: '/ws' });
    stop();
    expect(readdirSync(dir)).toEqual([]);
  });
});

describe('harness watchdog', () => {
  it('alerts once when the editor is alive and the heartbeat is stale', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ph-dog-'));
    beat(dir, 'h1', process.pid, 10 * 60_000);
    expect(watchdog(dir)).toMatch(/ALERT No heartbeat from the harness in \/w for 10 min/);
    expect(watchdog(dir)).toBe('');
  });

  it('stays quiet while the heartbeat is fresh', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ph-dog-'));
    beat(dir, 'h1', process.pid, 5_000);
    expect(watchdog(dir)).toBe('');
    expect(existsSync(join(dir, 'h1.json'))).toBe(true);
  });

  it('drops a closed window without alerting', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ph-dog-'));
    beat(dir, 'h1', DEAD_PID, 10 * 60_000);
    expect(watchdog(dir)).toBe('');
    expect(readdirSync(dir)).toEqual([]);
  });

  it('drops a restarted host without alerting, and judges each workspace on its own', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ph-dog-'));
    beat(dir, 'old', process.pid, 10 * 60_000);
    beat(dir, 'new', process.pid, 5_000);
    beat(dir, 'other', process.pid, 10 * 60_000, '/other');
    const out = watchdog(dir);
    expect(out).toMatch(/harness in \/other/);
    expect(out).not.toMatch(/harness in \/w /);
    expect(readdirSync(dir)).toEqual(['new.json']);
  });
});
