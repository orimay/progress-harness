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

  it('Dismiss hides it until the account signs in and out again', async () => {
    const { container, getByText, rerender } = render(SignedOutAlert, { props: { dev: dev('out'), send: vi.fn() } });
    await fireEvent.click(getByText('Dismiss'));
    expect(container.querySelector('[role="alert"]')).toBeNull();
    await rerender({ dev: dev('out'), send: vi.fn() });
    expect(container.querySelector('[role="alert"]')).toBeNull();
    await rerender({ dev: dev('in'), send: vi.fn() });
    await rerender({ dev: dev('out'), send: vi.fn() });
    expect(container.querySelector('[role="alert"]')?.textContent).toContain('me@work');
  });

  it('renders nothing while every account is signed in', () => {
    const { container } = render(SignedOutAlert, { props: { dev: dev('in'), send: vi.fn() } });
    expect(container.querySelector('[role="alert"]')).toBeNull();
  });
});
