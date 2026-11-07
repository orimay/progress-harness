/**
 * PUTTING A FILE INTO A TEXT BOX.
 *
 * The user asked for it (msg 2026-09-09, verbatim): _"Task capture must allow to paste images and
 * must autogrow on type."_ — the autogrow half lives in `textbox.ts`; this is the paste half.
 *
 * WIDENED FROM IMAGES TO ANY FILE, user 2026-09-22 verbatim: _"we must be able to attach files for
 * LLM to look at"_. A log, a stack trace, a PDF spec is context a worker needs exactly as much as a
 * screenshot, and every layer below this one already took any MIME: the intent field
 * (`CaptureAttachment`), the tracker's `attachment` row, and `attachment open <sid> --out <path>`,
 * which is how a worker gets the bytes onto disk to Read. The only thing images still get to
 * themselves is EYES — `vision-gate.ts` holds a task for an undescribed `image/` and nothing else —
 * so the blindness refusal in the capture box is scoped to images too.
 *
 * Split out of the component for the same reason `textbox.ts` is: the webview's Vue components are
 * not rendered under the test runner (see the test config), so anything with a rule in it lives in a pure
 * module that CAN be tested — what counts as an image, what a nameless screenshot is called, and
 * what is too big to carry.
 *
 * Where the bytes END UP is the user's own ruling (question `q9ia45k`): the tracker's SurrealDB,
 * as an `attachment` row. Nothing here writes anything — it only turns a clipboard into the
 * `CaptureAttachment` shape the `createTask` intent carries to the host.
 */
import type { CaptureAttachment } from '../shared/protocol.ts';

/**
 * Biggest single paste the box accepts, in decoded bytes. Matches the tracker's own ceiling
 * (`ATTACHMENT_MAX_BYTES` in `src/tracker/db/attachments.ts`) so the refusal happens HERE, in front
 * of the person who pasted it, rather than as a failed write they never see.
 */
export const PASTE_MAX_BYTES = 12 * 1024 * 1024;

/**
 * A drag that carries files off the disk. User 2026-10-05: _"can't drag files to add"_. Text
 * dragged around the page carries no `Files` type, so it is left to drop into the box as words.
 */
export const dragsFiles = (e: DragEvent): boolean => Array.from(e.dataTransfer?.types ?? []).includes('Files');

/** Every file on a clipboard, in paste order. Text pastes answer with an empty array. */
export function attachableFilesFrom(data: DataTransfer | null | undefined): File[] {
  const items = data?.items;
  if (!items) return [];
  const files: File[] = [];
  for (const item of Array.from(items)) {
    // `kind === 'file'` is the whole filter, and the ONLY one: it separates a copied FILE — a
    // screenshot, a copied `.log`, a PDF dragged off the desktop — from copied text, which arrives
    // as a `string` item and must go on being pasted as words. A screenshot from the system
    // clipboard arrives as a file item with no name.
    if (item.kind !== 'file') continue;
    const file = item.getAsFile();
    if (file) files.push(file);
  }
  return files;
}

/** Text-ish extensions a browser leaves untyped. Only used when the file itself reports no MIME. */
const TEXT_EXTENSIONS = new Set([
  'log',
  'txt',
  'md',
  'csv',
  'tsv',
  'json',
  'yaml',
  'yml',
  'toml',
  'ini',
  'conf',
  'diff',
  'patch',
  'sql',
  'ts',
  'tsx',
  'js',
  'jsx',
  'py',
  'rs',
  'go',
  'sh',
]);

/**
 * The MIME to file a picked/pasted file under. The browser types most files itself, but hands back
 * an EMPTY type for the ones with no registered extension — `.log`, `.conf`, a file with no suffix
 * at all — and an empty type would make `readAttachment` produce `data:;base64,…`, which is not a
 * storable attachment. So an untyped file is named by its extension where that is obviously text,
 * and `application/octet-stream` otherwise: the bytes are stored and readable either way, and the
 * MIME is what tells the worker reading the listing whether to expect text.
 */
export function mimeFor(file: { name?: string; type?: string }): string {
  const given = (file.type ?? '').trim();
  if (given !== '') return given;
  const ext = (file.name ?? '').split('.').pop()?.toLowerCase() ?? '';
  return TEXT_EXTENSIONS.has(ext) ? 'text/plain' : 'application/octet-stream';
}

/** An attachment the capture box must paint as a picture, and the only kind that needs eyes. */
export function isImage(a: { mime: string }): boolean {
  return a.mime.trim().toLowerCase().startsWith('image/');
}

/** Extension for a clipboard image that arrived without a name (`image/png` → `png`). */
export function extensionFor(mime: string): string {
  const sub = mime.split('/')[1] ?? 'png';
  return sub.split('+')[0].replace(/[^a-z0-9]/gi, '') || 'png';
}

/**
 * The name a pasted file is filed under. A system screenshot has no name at all (`image.png` at
 * best), so it is numbered by its position in the box — the user pastes two and can tell them
 * apart in the listing afterwards.
 */
export function pasteName(file: { name?: string; type: string }, index: number): string {
  const given = (file.name ?? '').trim();
  if (given !== '' && given.toLowerCase() !== 'image.png') return given;
  return `clipboard-${index + 1}.${extensionFor(file.type)}`;
}

/** Decoded byte length of a base64 payload, without decoding it. */
export function base64Bytes(data: string): number {
  const clean = data.replace(/\s/g, '');
  if (clean === '') return 0;
  const padding = clean.endsWith('==') ? 2 : clean.endsWith('=') ? 1 : 0;
  return Math.floor((clean.length * 3) / 4) - padding;
}

/** `12 KB` / `1.4 MB` — what the chip under the box shows. */
export function humanSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/**
 * Turn a `FileReader` data URL into the attachment the intent carries. `null` for anything that is
 * not a base64 data URL, or for a file over the ceiling — a REFUSAL, never a truncated image the
 * user would discover was unopenable only much later.
 *
 * `mime` overrides what the data URL declares, because for an untyped file the URL declares
 * nothing at all (`data:;base64,…`) and `mimeFor` has already worked out the better answer.
 */
export function attachmentFrom(
  name: string,
  dataUrl: string,
  mime?: string,
): CaptureAttachment | null {
  const m = /^data:([^;,]*);base64,(.*)$/s.exec(dataUrl.trim());
  if (!m) return null;
  const [, declared, data] = m;
  const type = (mime ?? declared ?? '').trim() || 'application/octet-stream';
  if (!data) return null;
  const size = base64Bytes(data);
  if (size === 0 || size > PASTE_MAX_BYTES) return null;
  return { name, mime: type, data };
}

/** Read one file into an attachment. Resolves `null` on a read error or a refused file. */
export function readAttachment(file: File, index: number): Promise<CaptureAttachment | null> {
  return new Promise(resolve => {
    const reader = new FileReader();
    reader.onerror = () => {
      resolve(null);
    };
    reader.onload = () => {
      resolve(
        typeof reader.result === 'string'
          ? attachmentFrom(pasteName(file, index), reader.result, mimeFor(file))
          : null,
      );
    };
    reader.readAsDataURL(file);
  });
}

/**
 * Every file handed in, read and named — the one call a component makes, whether the files came
 * off a clipboard or out of the file picker.
 */
export async function attachmentsFromFiles(
  files: File[],
  startIndex = 0,
): Promise<CaptureAttachment[]> {
  const read = await Promise.all(files.map((f, i) => readAttachment(f, startIndex + i)));
  return read.filter((a): a is CaptureAttachment => a !== null);
}

/**
 * What the box says when it did not take everything it was handed. Two causes, and a reader has to
 * be told which one they hit: a file the reader could not turn into bytes (unreadable, or past the
 * ceiling) is about THAT file, while a refused image is about the models in use and is fixed on the
 * Profiles tab. Empty string when everything landed, so the caller can assign it unconditionally.
 */
export function refusalFor(counts: { asked: number; read: number; blindImages: number }): string {
  const lines: string[] = [];
  const dropped = counts.asked - counts.read;
  if (dropped > 0)
    lines.push(
      dropped === 1
        ? `One file was not attached: it could not be read, or it is over ${humanSize(PASTE_MAX_BYTES)}.`
        : `${dropped} files were not attached: they could not be read, or they are over ${humanSize(PASTE_MAX_BYTES)}.`,
    );
  if (counts.blindImages > 0)
    lines.push(
      (counts.blindImages === 1
        ? 'That image was not attached: no model in use can read one.'
        : `Those ${counts.blindImages} images were not attached: no model in use can read one.`) +
        ' Give a model that reads images a place in the chain on the Profiles tab.',
    );
  return lines.join(' ');
}

/**
 * The four characters painted on the square that stands in for a file with no picture: its
 * extension, or `FILE` when it has none. Uppercased because it is a label and not a filename — the
 * name itself is printed beside it.
 */
export function fileBadge(name: string): string {
  const parts = name.trim().split('.');
  const ext = parts.length > 1 ? (parts.pop() ?? '') : '';
  const clean = ext.replace(/[^a-z0-9]/gi, '').slice(0, 4);
  return clean === '' ? 'FILE' : clean.toUpperCase();
}

/** What the thumbnail's `src` needs: the data URL the bytes came in as, rebuilt. */
export const previewUrl = (a: CaptureAttachment): string => `data:${a.mime};base64,${a.data}`;
