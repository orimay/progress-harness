import { describe, expect, it } from 'vitest';
import { connectFailureMessage } from './db/daemon.ts';

/**
 * MEASURED 2026-09-17: the board printed "SurrealDB connection failed … kill what is listening on
 * 27184" while that very daemon answered /health in 8ms and a fresh websocket connect+query in
 * 21ms. Following the advice would have killed the live tracker to fix a handshake that had
 * already recovered. The text now depends on whether the daemon answers.
 */
describe('what a failed handshake tells the user', () => {
  it('never says to kill a daemon that is answering', () => {
    const msg = connectFailureMessage(27184, true);
    expect(msg).not.toContain('xargs kill');
    expect(msg).toContain('IS RUNNING');
    expect(msg).toContain('do NOT kill it');
  });

  it('gives the shutdown recipe only when nothing answers on the port', () => {
    const msg = connectFailureMessage(27184, false);
    expect(msg).toContain('lsof -ti tcp:27184 -sTCP:LISTEN | xargs kill');
    expect(msg).toContain('never `kill -9`');
  });
});
