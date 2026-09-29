import { describe, expect, it } from 'vitest';
import { modelsFor, modelsLoading, restoreModelCache, type RosterStore } from './model-roster.ts';

/**
 * NO INVENTED MODELS. A CLI that has not answered offers nothing, and says so; the list it gave
 * last session is shown at once after a restart and marked as being checked again.
 */

const store = (saved: unknown): RosterStore => ({
  get: <T>() => saved as T,
  update: () => Promise.resolve(),
});

describe('the model roster', () => {
  it('offers no model for a CLI that has never answered', () => {
    expect(modelsLoading()).toBe(true);
    const shown = modelsFor('claude');
    expect(shown.models).toEqual([]);
    expect(shown.source).toBe('fallback');
  });

  it('shows the list kept from last session at once, stale so it is read again', () => {
    restoreModelCache(
      store({
        claude: { source: 'cli', sourceNote: 'read', models: [{ id: 'claude-opus-5' }] },
        gone: { source: 'cli', sourceNote: 'read', models: [{ id: 'x' }] },
      }),
    );
    expect(modelsLoading()).toBe(false);
    expect(modelsFor('claude').models.map(m => m.id)).toEqual(['claude-opus-5']);
    expect(modelsFor('claude').sourceNote).toContain('checking it again');
    // A backend with nothing kept stays empty rather than borrowing anyone's list.
    expect(modelsFor('opencode').models).toEqual([]);
  });
});
