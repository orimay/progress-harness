import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * THE SIDEBAR HEADER READS "Progress" AND THE ACTIVITY BAR WEARS THE EXTENSION ICON.
 *
 * USER REPORT, 2026-10-02: the sidebar still said "Progress: Board". VS Code titles a container
 * holding one view `<container title>: <view name>`, and drops the suffix only when the two are
 * equal — so the view's name has to be the container's title.
 *
 * USER REPORT, 2026-10-02: the activity bar kept the old folder glyph after a reload, though the
 * installed file was already the new one. VS Code serves the icon by URL and keeps the old image
 * for an unchanged path, so the icon lives at a path the old glyph never had.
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

  it('puts the circle-with-check icon on the activity bar, at a path the old glyph never had', () => {
    expect(container.icon).toBe('media/harness-activity.svg');
    expect(views[0].icon).toBe(container.icon);
    const svg = readFileSync(join(root, container.icon), 'utf8');
    expect(svg).toMatch(/^<svg[^>]*stroke="currentColor"/);
    expect(svg).toContain('<circle cx="12" cy="12" r="9"');
    expect(svg).toContain('d="M8.5 12.2l2.4 2.4 4.6-4.8"');
  });
});
