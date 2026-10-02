import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * THE SIDEBAR HEADER READS "Progress" AND THE ACTIVITY BAR WEARS THE EXTENSION ICON.
 *
 * USER REPORT, 2026-10-02: the sidebar still said "Progress: Board". VS Code titles a container
 * holding one view `<container title>: <view name>`, and drops the suffix only when the two are
 * equal — so the view's name has to be the container's title.
 */
const root = join(import.meta.dirname, '..', '..');
const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
const container = manifest.contributes.viewsContainers.activitybar.find(
  (c: { id: string }) => c.id === 'progress-harness',
);
const views = manifest.contributes.views['progress-harness'];

describe('the sidebar contribution', () => {
  it('reads Progress, without a view-name suffix', () => {
    expect(container.title).toBe('Progress');
    expect(views).toHaveLength(1);
    expect(views[0].name).toBe(container.title);
  });

  it('puts media/harness.svg on the activity bar', () => {
    expect(container.icon).toBe('media/harness.svg');
    expect(readFileSync(join(root, container.icon), 'utf8')).toMatch(/^<svg[^>]*stroke="currentColor"/);
  });
});
