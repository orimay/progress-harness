import { describe, expect, it } from 'vitest';
import { stopWedgedWebsocketDaemon, type WedgeStopper } from './daemon.ts';

/**
 * A daemon whose store answered HTTP while its websocket accepted no sessions (pid 37935, surreal
 * 3.2.4, 2026-11-03): its graceful SIGTERM shutdown tore the listener down and then waited forever
 * on one dead connection. These pin when the second SIGTERM is, and is not, sent.
 */
function fakeDaemon(opts: { exitsAfterSignals: number; ports: number[] | undefined }) {
  let signals = 0;
  const stopper: WedgeStopper = {
    signal: () => {
      signals++;
    },
    isAlive: () => signals < opts.exitsAfterSignals,
    ports: async () => opts.ports,
    sleep: async () => undefined,
  };
  return { stopper, signals: () => signals };
}

describe('stopWedgedWebsocketDaemon', () => {
  it('stops at one SIGTERM when the graceful shutdown completes', async () => {
    const daemon = fakeDaemon({ exitsAfterSignals: 1, ports: [] });
    expect(await stopWedgedWebsocketDaemon(1, daemon.stopper, 5, 5)).toBe(true);
    expect(daemon.signals()).toBe(1);
  });

  it('sends the second SIGTERM once the listener is gone and the drain is stuck', async () => {
    const daemon = fakeDaemon({ exitsAfterSignals: 2, ports: [] });
    expect(await stopWedgedWebsocketDaemon(1, daemon.stopper, 5, 5)).toBe(true);
    expect(daemon.signals()).toBe(2);
  });

  it('never sends a second signal while the daemon still listens', async () => {
    const daemon = fakeDaemon({ exitsAfterSignals: 2, ports: [64698] });
    expect(await stopWedgedWebsocketDaemon(1, daemon.stopper, 5, 5)).toBe(false);
    expect(daemon.signals()).toBe(1);
  });

  it('never sends a second signal when lsof cannot say', async () => {
    const daemon = fakeDaemon({ exitsAfterSignals: 2, ports: undefined });
    expect(await stopWedgedWebsocketDaemon(1, daemon.stopper, 5, 5)).toBe(false);
    expect(daemon.signals()).toBe(1);
  });

  it('reports failure when even the second signal leaves it alive', async () => {
    const daemon = fakeDaemon({ exitsAfterSignals: 3, ports: [] });
    expect(await stopWedgedWebsocketDaemon(1, daemon.stopper, 5, 5)).toBe(false);
    expect(daemon.signals()).toBe(2);
  });
});
