// @vitest-environment happy-dom
import { cleanup, fireEvent, render } from '@testing-library/vue';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { BoardSnapshot } from '../shared/protocol.ts';
import SignedOutAlert from './components/SignedOutAlert.vue';

/** A signed-out account shows an alert above every tab, with its own Sign in. */

afterEach(cleanup);

const dev = (auth: 'in' | 'out') =>
  ({
    profiles: [],
    accounts: [
      { id: 'work', backend: 'claude', label: 'me@work', detail: '', auth },
      { id: 'home', backend: 'claude', label: 'me@home', detail: '', auth: 'in' },
    ],
  }) as unknown as BoardSnapshot['dev'];

describe('signed-out alert', () => {
  it('names each signed-out account and signs it in', async () => {
    const send = vi.fn();
    const { container, getByText } = render(SignedOutAlert, { props: { dev: dev('out'), send } });
    const alert = container.querySelector('[role="alert"]');
    expect(alert?.textContent).toContain('me@work');
    expect(alert?.textContent).not.toContain('me@home');
    await fireEvent.click(getByText('Sign in'));
    expect(send).toHaveBeenCalledWith({ type: 'signInAccount', accountId: 'work' });
  });

  it('Dismiss asks the host to remember it, and a dismissed account shows nothing', async () => {
    const send = vi.fn();
    const { getByText } = render(SignedOutAlert, { props: { dev: dev('out'), send } });
    await fireEvent.click(getByText('Dismiss'));
    expect(send).toHaveBeenCalledWith({ type: 'dismissSignedOut', accountId: 'work' });
    cleanup();
    const gone = dev('out') as unknown as { accounts: { alertDismissed?: boolean }[] };
    gone.accounts[0]!.alertDismissed = true;
    const { container } = render(SignedOutAlert, { props: { dev: gone as unknown as BoardSnapshot['dev'], send } });
    expect(container.querySelector('[role="alert"]')).toBeNull();
  });

  it('renders nothing while every account is signed in', () => {
    const { container } = render(SignedOutAlert, { props: { dev: dev('in'), send: vi.fn() } });
    expect(container.querySelector('[role="alert"]')).toBeNull();
  });
});
