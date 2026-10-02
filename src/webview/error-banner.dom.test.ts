// @vitest-environment happy-dom
import { cleanup, render, screen } from '@testing-library/vue';
import { afterEach, describe, expect, it } from 'vitest';
import ErrorBanner from './components/ErrorBanner.vue';
import { activeTab } from './nav';

/** THE ERROR BANNER'S HINT names only what is below it on the tab that is open. */

afterEach(() => {
  cleanup();
  activeTab.value = 'board';
});

describe('the error banner hint', () => {
  it('does not mention profiles on the All Tasks tab', () => {
    activeTab.value = 'all';
    render(ErrorBanner, { props: { message: 'the board did not answer within 35s' } });
    expect(screen.queryByText(/edit profiles/)).toBeNull();
    expect(screen.getByText('Workers resume once the tracker is healthy.')).toBeTruthy();
  });

  it('still offers editing profiles on the Profiles tab', () => {
    activeTab.value = 'profiles';
    render(ErrorBanner, { props: { message: 'the board did not answer within 35s' } });
    expect(screen.getByText(/You can still edit profiles below/)).toBeTruthy();
  });
});
