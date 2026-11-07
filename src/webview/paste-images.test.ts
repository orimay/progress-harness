import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  attachableFilesFrom,
  attachmentFrom,
  attachmentsFromFiles,
  base64Bytes,
  extensionFor,
  fileBadge,
  humanSize,
  isImage,
  mimeFor,
  PASTE_MAX_BYTES,
  pasteName,
  previewUrl,
  refusalFor,
} from './paste-images';

/**
 * PUTTING A FILE INTO THE CAPTURE BOX — the rules, away from the component.
 *
 * The user asked for it ("Task capture must allow to paste images", then 2026-09-22: "we must be
 * able to attach files for LLM to look at"); where the bytes then live is their own ruling
 * `q9ia45k` (the tracker's database). These cover the decisions the box makes before anything is
 * sent: what counts as an attachable file, what a nameless screenshot is called, what MIME an
 * untyped file is filed under, and what is refused outright rather than stored half-readable.
 */

const PNG_1PX =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

/** A stand-in for the clipboard: only the two fields `attachableFilesFrom` reads are real. */
const clipboard = (items: { kind: string; type: string; file?: unknown }[]) =>
  ({
    items: items.map(i => ({ ...i, getAsFile: () => i.file ?? null })),
  }) as unknown as DataTransfer;

describe('what counts as an attachable file', () => {
  it('takes FILES off the clipboard, in paste order', () => {
    const a = { name: 'a.png', type: 'image/png' };
    const b = { name: 'b.jpg', type: 'image/jpeg' };
    const files = attachableFilesFrom(
      clipboard([
        { kind: 'file', type: 'image/png', file: a },
        { kind: 'file', type: 'image/jpeg', file: b },
      ]),
    );
    expect(files).toEqual([a, b]);
  });

  it('ignores pasted TEXT, even when the text is about an image', () => {
    expect(
      attachableFilesFrom(clipboard([{ kind: 'string', type: 'text/plain', file: { name: 'x' } }])),
    ).toEqual([]);
  });

  /** THE WHOLE POINT of the 2026-09-22 widening: a log or a PDF is context a worker reads, and it
   *  used to be dropped on the floor here because it was not an image. */
  it('takes a pasted NON-image file too', () => {
    const pdf = { name: 'spec.pdf', type: 'application/pdf' };
    const log = { name: 'run.log', type: '' };
    expect(
      attachableFilesFrom(
        clipboard([
          { kind: 'file', type: 'application/pdf', file: pdf },
          { kind: 'file', type: '', file: log },
        ]),
      ),
    ).toEqual([pdf, log]);
  });

  it('survives a paste with no clipboard data at all', () => {
    expect(attachableFilesFrom(null)).toEqual([]);
    expect(attachableFilesFrom(undefined)).toEqual([]);
  });

  it('knows which of them needs eyes', () => {
    expect(isImage({ mime: 'IMAGE/PNG' })).toBe(true);
    expect(isImage({ mime: 'application/pdf' })).toBe(false);
    expect(isImage({ mime: 'text/plain' })).toBe(false);
  });
});

describe('the MIME an untyped file is filed under', () => {
  it('keeps what the browser said, when it said anything', () => {
    expect(mimeFor({ name: 'a.png', type: 'image/png' })).toBe('image/png');
    expect(mimeFor({ name: 'spec.pdf', type: 'application/pdf' })).toBe('application/pdf');
  });

  /** A `.log` has no registered type, so the browser hands back `''` — which would produce
   *  `data:;base64,…` and an attachment nobody can store. */
  it('reads the extension when it did not, and says text where that is obvious', () => {
    expect(mimeFor({ name: 'run.log', type: '' })).toBe('text/plain');
    expect(mimeFor({ name: 'Dockerfile', type: '' })).toBe('application/octet-stream');
    expect(mimeFor({ name: 'archive.bin', type: '' })).toBe('application/octet-stream');
  });
});

describe('the square that stands in for a file with no picture', () => {
  it('is the extension, short and upper case', () => {
    expect(fileBadge('run.log')).toBe('LOG');
    expect(fileBadge('spec.pdf')).toBe('PDF');
    expect(fileBadge('notes.tar.gz')).toBe('GZ');
  });

  it('says FILE when there is no extension to show', () => {
    expect(fileBadge('Dockerfile')).toBe('FILE');
    expect(fileBadge('')).toBe('FILE');
  });
});

describe('what the box says when it did not take everything', () => {
  it('stays quiet when everything landed', () => {
    expect(refusalFor({ asked: 2, read: 2, blindImages: 0 })).toBe('');
  });

  it('names the ceiling for a file it could not read', () => {
    const said = refusalFor({ asked: 2, read: 1, blindImages: 0 });
    expect(said).toContain('One file was not attached');
    expect(said).toContain('12.0 MB');
  });

  it('sends a refused IMAGE to the Profiles tab, which is where that is fixed', () => {
    const said = refusalFor({ asked: 1, read: 1, blindImages: 1 });
    expect(said).toContain('no model in use can read one');
    expect(said).toContain('Profiles tab');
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
  it('reads every file handed in and drops what it must refuse', async () => {
    // A minimal FileReader: `attachmentsFromFiles` is the only caller and it wants a data URL.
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
      // What an untyped `.log` actually looks like coming out of a FileReader.
      const log = { name: 'run.log', type: '', url: 'data:;base64,aGVsbG8=' };
      const out = await attachmentsFromFiles([good, unreadable, log] as unknown as File[]);
      expect(out).toEqual([
        { name: 'clipboard-1.png', mime: 'image/png', data: PNG_1PX },
        { name: 'run.log', mime: 'text/plain', data: 'aGVsbG8=' },
      ]);
    } finally {
      (globalThis as { FileReader: unknown }).FileReader = prev;
    }
  });
});

/**
 * SOURCE-SHAPE GUARD: the capture box must keep a paste handler. The Vue components are not
 * rendered under the test runner, so the only way to hold this is to read the source — the same technique
 * `textbox.test.ts` uses for "no text box submits on a bare Enter".
 */
describe('the capture box itself', () => {
  it('handles @paste and sends what it collected with the task', () => {
    const src = readFileSync(resolve(__dirname, 'components/TasksTab.vue'), 'utf8');
    expect(src).toContain('@paste');
    expect(src).toContain('attachableFilesFrom');
    expect(src).toContain('attachments:');
  });

  /** The clipboard is not enough: the file a worker needs is usually one on disk, and there has to
   *  be a control that opens it. */
  it('offers a file picker that takes any file, not just images', () => {
    const src = readFileSync(resolve(__dirname, 'components/TasksTab.vue'), 'utf8');
    expect(src).toContain('type="file"');
    expect(src).toContain('multiple');
    expect(src).not.toContain('accept="image');
    expect(src).toContain('@click="pickFiles"');
  });

  /** USER RULING, 2026-09-22: "if no visual capability, forbid attachments" — about IMAGES. A log
   *  needs no eyes, and refusing one for blindness would refuse the whole feature. */
  it('scopes the blindness refusal to images', () => {
    const src = readFileSync(resolve(__dirname, 'components/TasksTab.vue'), 'utf8');
    expect(src).toContain('blind.value ? found.filter(a => !isImage(a)) : found');
  });
});
