import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  attachmentFrom,
  attachmentsFromPaste,
  base64Bytes,
  extensionFor,
  humanSize,
  imageFilesFrom,
  PASTE_MAX_BYTES,
  pasteName,
  previewUrl,
} from './paste-images';

/**
 * PASTING A SCREENSHOT INTO THE CAPTURE BOX — the rules, away from the component.
 *
 * The user asked for it ("Task capture must allow to paste images"); where the bytes then live is
 * their own ruling `q9ia45k` (the tracker's database). These cover the decisions the box makes
 * before anything is sent: what counts as an image, what a nameless screenshot is called, and what
 * is refused outright rather than stored half-readable.
 */

const PNG_1PX =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

/** A stand-in for the clipboard: only the two fields `imageFilesFrom` reads are real. */
const clipboard = (items: { kind: string; type: string; file?: unknown }[]) =>
  ({
    items: items.map(i => ({ ...i, getAsFile: () => i.file ?? null })),
  }) as unknown as DataTransfer;

describe('what counts as a pasted image', () => {
  it('takes image FILES off the clipboard, in paste order', () => {
    const a = { name: 'a.png', type: 'image/png' };
    const b = { name: 'b.jpg', type: 'image/jpeg' };
    const files = imageFilesFrom(
      clipboard([
        { kind: 'file', type: 'image/png', file: a },
        { kind: 'file', type: 'image/jpeg', file: b },
      ]),
    );
    expect(files).toEqual([a, b]);
  });

  it('ignores pasted TEXT, even when the text is about an image', () => {
    expect(
      imageFilesFrom(clipboard([{ kind: 'string', type: 'text/plain', file: { name: 'x' } }])),
    ).toEqual([]);
  });

  it('ignores a pasted non-image file', () => {
    expect(
      imageFilesFrom(clipboard([{ kind: 'file', type: 'application/pdf', file: { name: 'x' } }])),
    ).toEqual([]);
  });

  it('survives a paste with no clipboard data at all', () => {
    expect(imageFilesFrom(null)).toEqual([]);
    expect(imageFilesFrom(undefined)).toEqual([]);
  });
});

describe('naming a screenshot the clipboard did not name', () => {
  it('numbers it by its place in the box, with the extension its type implies', () => {
    expect(pasteName({ type: 'image/png' }, 0)).toBe('clipboard-1.png');
    expect(pasteName({ name: '', type: 'image/jpeg' }, 1)).toBe('clipboard-2.jpeg');
    // Chromium hands every clipboard bitmap the same placeholder name; that is not a name.
    expect(pasteName({ name: 'image.png', type: 'image/png' }, 2)).toBe('clipboard-3.png');
  });

  it('keeps a real name when the file has one', () => {
    expect(pasteName({ name: 'design-v3.png', type: 'image/png' }, 0)).toBe('design-v3.png');
  });

  it('falls back to png for a type it cannot read', () => {
    expect(extensionFor('image/svg+xml')).toBe('svg');
    expect(extensionFor('nonsense')).toBe('png');
  });
});

describe('turning a data URL into what the intent carries', () => {
  it('splits off the mime and the base64 payload', () => {
    expect(attachmentFrom('clipboard-1.png', `data:image/png;base64,${PNG_1PX}`)).toEqual({
      name: 'clipboard-1.png',
      mime: 'image/png',
      data: PNG_1PX,
    });
  });

  it('rebuilds the same URL for the thumbnail', () => {
    const a = attachmentFrom('clipboard-1.png', `data:image/png;base64,${PNG_1PX}`)!;
    expect(previewUrl(a)).toBe(`data:image/png;base64,${PNG_1PX}`);
  });

  it('REFUSES anything that is not a base64 data URL', () => {
    expect(attachmentFrom('x.png', 'https://example.com/x.png')).toBeNull();
    expect(attachmentFrom('x.png', 'data:image/png,plain')).toBeNull();
    expect(attachmentFrom('x.png', '')).toBeNull();
  });

  it('REFUSES a file over the ceiling rather than sending one the tracker will reject', () => {
    const huge = 'A'.repeat(Math.ceil((PASTE_MAX_BYTES + 1024) * (4 / 3)));
    expect(attachmentFrom('big.png', `data:image/png;base64,${huge}`)).toBeNull();
  });

  it('measures the DECODED size, and prints it the way a person reads it', () => {
    expect(base64Bytes(PNG_1PX)).toBe(Buffer.from(PNG_1PX, 'base64').length);
    expect(humanSize(512)).toBe('512 B');
    expect(humanSize(2048)).toBe('2 KB');
    expect(humanSize(3 * 1024 * 1024)).toBe('3.0 MB');
  });
});

describe('a whole paste', () => {
  it('reads every image on the clipboard and drops what it must refuse', async () => {
    // A minimal FileReader: `attachmentsFromPaste` is the only caller and it wants a data URL.
    class FakeReader {
      result: null | string = null;
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      readAsDataURL(file: { url?: string }) {
        this.result = file.url ?? null;
        if (this.result === null) this.onerror?.();
        else this.onload?.();
      }
    }
    const prev = globalThis.FileReader;
    (globalThis as { FileReader: unknown }).FileReader = FakeReader;
    try {
      const good = {
        name: 'image.png',
        type: 'image/png',
        url: `data:image/png;base64,${PNG_1PX}`,
      };
      const unreadable = { name: 'broken.png', type: 'image/png' };
      const out = await attachmentsFromPaste(
        clipboard([
          { kind: 'file', type: 'image/png', file: good },
          { kind: 'file', type: 'image/png', file: unreadable },
        ]),
      );
      expect(out).toEqual([{ name: 'clipboard-1.png', mime: 'image/png', data: PNG_1PX }]);
    } finally {
      (globalThis as { FileReader: unknown }).FileReader = prev;
    }
  });
});

/**
 * SOURCE-SHAPE GUARD: the capture box must keep a paste handler. The Vue components are not
 * rendered under vitest, so the only way to hold this is to read the source — the same technique
 * `textbox.test.ts` uses for "no text box submits on a bare Enter".
 */
describe('the capture box itself', () => {
  it('handles @paste and sends what it collected with the task', () => {
    const src = readFileSync(resolve(__dirname, 'components/TasksTab.vue'), 'utf8');
    expect(src).toContain('@paste');
    expect(src).toContain('attachmentsFromPaste');
    expect(src).toContain('attachments:');
  });
});
