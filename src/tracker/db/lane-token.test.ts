import { existsSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createGuideDir } from './guide-dir.ts';
import { TRIAGE_LEASE_MS, triageLaneToken } from './messages.ts';

/**
 * A LANE MUST STILL BE ITSELF ON THE NEXT CALL (task nr14ki9fee3mbkaj80kv).
 *
 * Every `guide` call is a separate short-lived process, so a token built from `process.pid` names
 * a different lane every time it is asked. Measured 2026-09-20 from an opencode shell, where
 * neither `CLAUDE_PID` nor `CLAUDE_CODE_SESSION_ID` is set (note dx1070cf): the first triage call
 * claimed the head, and the second was refused its own checkout with `checked out to another
 * triage lane`, which makes a claim -> extract -> link triage impossible from any plain shell.
 *
 * TESTS-ENCODE-THE-BUG: every anonymous case below asks for the token with a DIFFERENT `pid`,
 * because that is the only thing that actually changed between the two calls that fought.
 */
describe('triageLaneToken', () => {
  let root: string;
  const saved = {
    lane: process.env.GUIDE_LANE,
    session: process.env.CLAUDE_CODE_SESSION_ID,
    pid: process.env.CLAUDE_PID,
  };

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'harness-lane-token-'));
    delete process.env.GUIDE_LANE;
    delete process.env.CLAUDE_CODE_SESSION_ID;
    delete process.env.CLAUDE_PID;
  });

  afterEach(() => {
    for (const [key, value] of [
      ['GUIDE_LANE', saved.lane],
      ['CLAUDE_CODE_SESSION_ID', saved.session],
      ['CLAUDE_PID', saved.pid],
    ] as const) {
      // `Reflect.deleteProperty`, not `delete env[key]`: the key is computed, and a static delete
      // per variable would be three copies of this loop.
      if (value === undefined) Reflect.deleteProperty(process.env, key);
      else process.env[key] = value;
    }
    rmSync(root, { recursive: true, force: true });
  });

  it('hands two different processes on one checkout the SAME anonymous lane', () => {
    createGuideDir(root);
    const first = triageLaneToken(root, 4001);
    const second = triageLaneToken(root, 4002);
    expect(first).toBe('no-session:4001');
    expect(second).toBe(first);
  });

  it('records the anonymous token where the next process can read it', () => {
    createGuideDir(root);
    triageLaneToken(root, 4001);
    expect(readFileSync(join(root, '.guide', 'triage-lane'), 'utf8').trim()).toBe(
      'no-session:4001',
    );
  });

  it('mints a fresh token once the recorded one has been silent for a whole lease', () => {
    // The rotation window IS the checkout lease, so by the time this happens any claim the old
    // token holds has lapsed too and is free for whoever asks next.
    createGuideDir(root);
    expect(triageLaneToken(root, 4001)).toBe('no-session:4001');
    const stale = new Date(Date.now() - TRIAGE_LEASE_MS - 1000);
    utimesSync(join(root, '.guide', 'triage-lane'), stale, stale);
    expect(triageLaneToken(root, 4002)).toBe('no-session:4002');
  });

  it('renews the recording on every call, so a working lane never goes stale under itself', () => {
    createGuideDir(root);
    const path = join(root, '.guide', 'triage-lane');
    triageLaneToken(root, 4001);
    const almost = new Date(Date.now() - TRIAGE_LEASE_MS + 60_000);
    utimesSync(path, almost, almost);
    expect(triageLaneToken(root, 4002)).toBe('no-session:4001');
    // Renewed by the call above: the next one is nowhere near the rotation window.
    utimesSync(path, new Date(Date.now() - 1000), new Date(Date.now() - 1000));
    expect(triageLaneToken(root, 4003)).toBe('no-session:4001');
  });

  it('leaves the harness case exactly as it was — the session already names the lane', () => {
    createGuideDir(root);
    process.env.CLAUDE_CODE_SESSION_ID = 'sess-abc';
    process.env.CLAUDE_PID = '777';
    expect(triageLaneToken(root, 4001)).toBe('sess-abc:777');
    expect(existsSync(join(root, '.guide', 'triage-lane'))).toBe(false);
  });

  it('lets GUIDE_LANE win over everything, which is how a lane states its own identity', () => {
    createGuideDir(root);
    process.env.GUIDE_LANE = 'lane-a';
    expect(triageLaneToken(root, 4001)).toBe('lane-a');
    expect(existsSync(join(root, '.guide', 'triage-lane'))).toBe(false);
  });

  it('never reuses a token another session minted, so the holder it reports is true', () => {
    createGuideDir(root);
    writeFileSync(join(root, '.guide', 'triage-lane'), 'sess-other:4001\n');
    process.env.CLAUDE_CODE_SESSION_ID = 'sess-mine';
    expect(triageLaneToken(root, 4002)).toBe('sess-mine:4002');
  });

  it('creates no tracker in a folder that has none, and still answers', () => {
    expect(triageLaneToken(root, 4001)).toBe('no-session:4001');
    expect(existsSync(join(root, '.guide'))).toBe(false);
  });
});
