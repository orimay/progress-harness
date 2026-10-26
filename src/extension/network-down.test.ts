import { describe, expect, it } from 'vitest';
import { networkLine, offlineSince, readNetwork, runNetworkDown } from './network-down.ts';

/**
 * INTERNET DOWN, THEN UP. User report 2026-10-26: "Make sure harness properly works with internet
 * going down and up". A worker that cannot reach the model API exits on the CLI's own connection
 * error; the strings below are what each CLI prints.
 */

/** `claude -p --output-format text` once its retries are spent. */
const CLAUDE_TEXT = 'API Error: Connection error.';
/** The same run's result event, as `stream-json` prints it. */
const CLAUDE_JSON =
  '{"type":"result","subtype":"success","is_error":true,"result":"API Error: Connection error."}';
/** opencode's error event under `--format json`. */
const OPENCODE_JSON =
  '{"type":"error","error":{"name":"UnknownError","data":{"message":"Unable to connect. Is the computer able to access the url?"}}}';
/** opencode's log line when DNS is gone. */
const OPENCODE_LOG = 'level=ERROR message=failed error="getaddrinfo ENOTFOUND api.anthropic.com"';

const run = (stdoutTail: string, ended?: string) => ({ stdoutTail, ended });

describe('runNetworkDown', () => {
  it('reads every CLI form of a connection failure, on stdout or stderr', () => {
    expect(runNetworkDown(run(CLAUDE_TEXT))).toBe(true);
    expect(runNetworkDown(run(CLAUDE_JSON))).toBe(true);
    expect(runNetworkDown(run('build · x\n' + OPENCODE_JSON))).toBe(true);
    expect(runNetworkDown(run('', OPENCODE_LOG))).toBe(true);
    expect(runNetworkDown(run('', 'Error: fetch failed'))).toBe(true);
    expect(runNetworkDown(run('API Error: Request timed out.'))).toBe(true);
  });

  it('is silent on an ordinary run and on a worker that only talks about the network', () => {
    expect(runNetworkDown(run(''))).toBe(false);
    expect(runNetworkDown(run('done, task complete'))).toBe(false);
    expect(runNetworkDown(run('the user saw "API Error: Connection error." yesterday'))).toBe(false);
    expect(runNetworkDown(run('I checked ECONNREFUSED handling in daemon.ts'))).toBe(false);
    // A different API error is not the network.
    expect(runNetworkDown(run('API Error: 529 overloaded_error'))).toBe(false);
  });
});

describe('readNetwork — down, still down, up', () => {
  it('flags offline once, keeps it through the outage, and clears it on the first run that gets through', () => {
    expect(offlineSince()).toBeUndefined();
    expect(readNetwork(run(CLAUDE_TEXT), 1_000)).toEqual({ offline: true, change: 'down' });
    expect(offlineSince()).toBe(1_000);
    // Many retries during the outage: still offline, no new change to announce, since unchanged.
    for (let i = 0; i < 20; i++) expect(readNetwork(run(OPENCODE_JSON), 2_000 + i)).toEqual({ offline: true });
    expect(offlineSince()).toBe(1_000);
    // Network back: a run with real output.
    expect(readNetwork(run('progress logged, complete sent'), 9_000)).toEqual({ offline: false, change: 'up' });
    expect(offlineSince()).toBeUndefined();
    // And stays quiet while online.
    expect(readNetwork(run('ok'))).toEqual({ offline: false });
  });

  it('says what happened on each change, and that nothing is judged or written', () => {
    const down = networkLine('down', 'task');
    expect(down).toMatch(/^OFFLINE/);
    expect(down).toContain('not judged');
    expect(down).toContain('retries by itself');
    expect(networkLine('up', 'validate', 42_000)).toBe(
      "ONLINE again after 42s offline: a validate run got through, the lanes carry on from each task's work log.",
    );
  });
});
