import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { closeImagePreview, openImagePreview, previewImage } from './image-preview.ts';
import { attachmentOpenTitle, IMAGE_PREVIEW_CLOSE_TITLE } from './useBoard.ts';

/**
 * THE PICTURE IS BY THE BOX YOU TYPE IN, AND A CLICK MAKES IT BIG.
 *
 * USER, 2026-09-22, verbatim: _"attached images could live closer to input, with preview on
 * click"_. Two demands, and the first is the one a later refactor loses silently: the attachments
 * section is the LAST thing on a task card, against the "Add context" box, and not back above the
 * folded body where it used to sit — a picture and the box you describe it into have to be on
 * screen at the same time or neither is usable.
 *
 * The second demand is on top of the inline preview, never instead of it: the capped copy stays on
 * the card (that is what `task-attachments-surface.test.ts` pins) and the click opens the SAME
 * bytes at full size.
 *
 * The Vue components are not mounted here — see `vitest.config.ts`, the webview is proven in a real
 * browser against `dist/web/preview.html`. The module below is real code and is tested as such;
 * everything else is the seam a browser run cannot fail on later without somebody noticing.
 */

const root = resolve(import.meta.dirname, '../..');
const read = (rel: string): string => readFileSync(resolve(root, rel), 'utf8');
const templateOf = (src: string): string => src.slice(src.indexOf('<template>'));

describe('the one image that is up', () => {
  beforeEach(() => closeImagePreview());

  it('starts with nothing up, so a board that was never clicked paints no dialog', () => {
    expect(previewImage.value).toBeNull();
  });

  it('holds what it was handed — a src the caller already has, never an id to go and fetch', () => {
    // The whole point: no second read of a 12 MB file for a picture that is on screen already.
    openImagePreview({ name: 'clipboard-2.png', src: 'data:image/png;base64,AAA', alt: 'the board' });
    expect(previewImage.value).toEqual({
      name: 'clipboard-2.png',
      src: 'data:image/png;base64,AAA',
      alt: 'the board',
    });
  });

  it('REPLACES rather than stacks: one image is up at a time, and it is the last one asked for', () => {
    openImagePreview({ name: 'a.png', src: 'data:image/png;base64,AAA', alt: 'a' });
    openImagePreview({ name: 'b.png', src: 'data:image/png;base64,BBB', alt: 'b' });
    expect(previewImage.value?.name).toBe('b.png');
  });

  it('clears on close, so the dialog can drop the decoded image instead of holding it', () => {
    openImagePreview({ name: 'a.png', src: 'data:image/png;base64,AAA', alt: 'a' });
    closeImagePreview();
    expect(previewImage.value).toBeNull();
  });
});

describe('the files on a task sit against the box you write in', () => {
  const template = templateOf(read('src/webview/components/TaskRow.vue'));

  it('paints the attachments AFTER the body and the tag row, not above them', () => {
    // Where it used to be. A card carrying an ask, criteria, questions, notes and a message is
    // several screens long, so "somewhere in the middle" means the picture and the input are never
    // visible together.
    const body = template.indexOf('bodyLabel');
    const tags = template.indexOf('v-for="tag in props.task.tags"', template.indexOf('v-if="open"'));
    const attachments = template.indexOf(':label="`Attachments (${props.task.attachments.length})`"');
    expect(body).toBeGreaterThan(-1);
    expect(tags).toBeGreaterThan(body);
    expect(attachments).toBeGreaterThan(tags);
  });

  it('paints them DIRECTLY above the Add-context box, with no section in between', () => {
    const attachments = template.indexOf(':label="`Attachments (${props.task.attachments.length})`"');
    expect(attachments).toBeGreaterThan(-1);
    const input = template.indexOf('aria-label="Add context to this task"');
    expect(input).toBeGreaterThan(attachments);
    // Nothing else may be introduced between the two: the only section label allowed after the
    // files is the input's own.
    const between = template.slice(attachments, input);
    expect(between.match(/:class="ui\.sectionLabel\(\)"/g) ?? []).toHaveLength(1);
    expect(between).not.toContain('<CollapsibleSection');
  });
});

describe('a click on an image opens it full size', () => {
  const row = templateOf(read('src/webview/components/TaskRow.vue'));
  const tab = templateOf(read('src/webview/components/TasksTab.vue'));

  it('wraps the card image in a real <button>, not a click on a bare <img>', () => {
    // A `@click` on an `<img>` has no name, no focus ring and no keyboard — it is invisible to
    // anyone not using a mouse.
    expect(row).toContain('@click="showFile(file)"');
    expect(row).toContain(':aria-label="`Open ${file.name} at full size`"');
    expect(row).toMatch(/<button[^>]*v-if="previewKind\(file\.mime\) === 'image' && mediaReady/);
  });

  it('opens the HELD QUESTION’s file the same way — one gesture, not two', () => {
    // The vision-hold preview is the surface where reading the picture matters most: the person
    // answering is the only reader it will ever have.
    expect(row.match(/@click="showFile\(file\)"/g) ?? []).toHaveLength(2);
  });

  it('leaves the VIDEO alone: a click on a player is a play', () => {
    const video = /<video[\s\S]*?><\/video>/.exec(row)?.[0] ?? '';
    expect(video).toContain('controls');
    expect(video).not.toContain('@click');
  });

  it('hands over the src the card is already painting, and fetches nothing', () => {
    const src = read('src/webview/components/TaskRow.vue');
    expect(src).toContain('src: mediaSrc(file.id),');
    expect(src).toContain("import { openImagePreview } from '../image-preview';");
  });

  it('does the same for a pasted thumbnail, before the task is even filed', () => {
    // These are 48px and `object-cover` — cropped — so "is this the right screenshot?" cannot be
    // answered from the row itself.
    expect(tab).toContain('@click="showPasted(a, i)"');
    expect(tab).toContain(':aria-label="`Open pasted image ${a.name} at full size`"');
  });

  it('explains the gesture before it is made', () => {
    expect(attachmentOpenTitle('clipboard-2.png')).toContain('clipboard-2.png');
    expect(attachmentOpenTitle('clipboard-2.png').length).toBeGreaterThan(24);
    expect(IMAGE_PREVIEW_CLOSE_TITLE).toMatch(/Esc/);
    // The cursor is the only hint a picture can carry without words.
    expect(read('src/webview/components/TaskRow.vue')).toContain('cursor-zoom-in');
    expect(read('src/webview/components/TasksTab.vue')).toContain('cursor-zoom-in');
  });
});

describe('the full-size view', () => {
  const dialog = read('src/webview/components/ImagePreviewDialog.vue');

  it('is a native <dialog> opened modally — Esc, the focus trap and the backdrop come with it', () => {
    expect(dialog).toContain('<dialog');
    expect(dialog).toContain('dialog.showModal()');
    // `@close` fires for EVERY way it can be dismissed, so the module follows the element rather
    // than the other way round — otherwise Esc leaves the state saying an image is still up.
    expect(dialog).toContain('@close="closeImagePreview()"');
  });

  it('closes on a click on the dim area around the picture, and only there', () => {
    expect(dialog).toContain('if (e.target === el.value) closeImagePreview();');
  });

  it('builds nothing while it is shut', () => {
    // A closed `<dialog>` stays in the document; an `<img src>` left inside it holds a whole
    // decoded screenshot for a board nobody is looking at through it.
    expect(dialog).toContain('v-if="previewImage"');
  });

  it('shows the picture at its own size, never cropped and never upscaled', () => {
    expect(dialog).toContain('object-contain');
    expect(dialog).toMatch(/max-w-full max-h-\[\d+vh\]/);
  });

  it('names the file it is showing and says how to get out', () => {
    expect(dialog).toContain('{{ previewImage.name }}');
    expect(dialog).toContain(':title="IMAGE_PREVIEW_CLOSE_TITLE"');
  });

  it('is mounted ONCE, by the shell, rather than per task card', () => {
    const app = read('src/webview/App.vue');
    expect(app).toContain("import ImagePreviewDialog from './components/ImagePreviewDialog.vue';");
    expect(app).toContain('<ImagePreviewDialog />');
  });
});
