import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * THE NOTES SIT AGAINST THE BOX THAT ADDS THEM.
 *
 * USER, 2026-10-03, verbatim: _"context added and add context must live together"_. A note sent
 * from the "Add context" box has to show up right beside it, so the "Context added" section
 * follows the box with nothing in between. The attachments keep their own pairing directly above
 * the box (`image-preview-on-click.test.ts`), which is why the notes go below it.
 */

const root = resolve(import.meta.dirname, '../..');
const src = readFileSync(resolve(root, 'src/webview/components/TaskRow.vue'), 'utf8');
const template = src.slice(src.indexOf('<template>'));

describe('the Context added section on an open task card', () => {
  it('follows the Add context box directly, with no section in between', () => {
    const input = template.indexOf('aria-label="Add context to this task"');
    const notes = template.indexOf(':label="`Context added (${props.task.notes.length})`"');
    expect(input).toBeGreaterThan(-1);
    expect(notes).toBeGreaterThan(input);
    // Up to the notes section's own opening tag, so only what sits between the two is checked.
    const between = template.slice(input, template.lastIndexOf('<CollapsibleSection', notes));
    expect(between).not.toContain('<CollapsibleSection');
    expect(between).not.toContain(':class="ui.sectionLabel()"');
    expect(between).not.toContain(':class="ui.meta()"');
  });

  it('appears once, so no second copy sits elsewhere on the card', () => {
    expect(template.match(/:label="`Context added \(/g) ?? []).toHaveLength(1);
  });
});
