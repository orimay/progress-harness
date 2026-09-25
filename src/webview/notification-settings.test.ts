import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { NotificationKind } from '../shared/protocol.ts';
import { controlKeyFor } from './in-flight.ts';

/**
 * THE NOTIFICATION SWITCHES ON THE PROFILES TAB. A source walk, as in `role-switched-off.test.ts`:
 * this tree has no component renderer (see `vitest.config.ts`). What fires is pinned host-side in
 * `extension/notifications.test.ts`.
 */
const dir = import.meta.dirname;
const read = (...parts: string[]): string => readFileSync(resolve(dir, ...parts), 'utf8');
const panel = read('components', 'NotificationSettings.vue');
const profilesTab = read('components', 'ProfilesTab.vue');

describe('the notification switches', () => {
  it('offer one checkbox row per kind', () => {
    for (const kind of Object.values(NotificationKind)) expect(panel).toContain(`kind: '${kind}'`);
    expect(panel).toContain('type="checkbox"');
    expect(panel).toContain(':checked="settings[row.kind]"');
  });

  it('send the row kind and the box state as `setNotification`', () => {
    expect(panel).toContain("type: 'setNotification'");
    expect(panel).toContain('enabled: ($event.target as HTMLInputElement).checked');
  });

  it('are read from the snapshot on the Profiles tab', () => {
    expect(profilesTab).toContain(':settings="dev.notifications"');
  });

  it('go busy per row, so one pending write does not grey the others', () => {
    expect(controlKeyFor({ type: 'setNotification', kind: 'questions', enabled: false })).toBe(
      'setNotification:questions',
    );
  });
});
