/**
 * PASTING AN IMAGE INTO A TEXT BOX.
 *
 * The user asked for it (msg 2026-09-09, verbatim): _"Task capture must allow to paste images and
 * must autogrow on type."_ — the autogrow half lives in `textbox.ts`; this is the paste half.
 *
 * Split out of the component for the same reason `textbox.ts` is: the webview's Vue components are
 * not rendered under vitest (see `vitest.config.ts`), so anything with a rule in it lives in a pure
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

/** Every image file on a clipboard, in paste order. Text pastes answer with an empty array. */
export function imageFilesFrom(data: DataTransfer | null | undefined): File[] {
  const items = data?.items;
  if (!items) return [];
  const files: File[] = [];
  for (const item of Array.from(items)) {
    // `kind === 'file'` is what separates a copied IMAGE from copied text that merely mentions one;
    // a screenshot from the system clipboard arrives as a file item with no name.
    if (item.kind !== 'file' || !item.type.startsWith('image/')) continue;
    const file = item.getAsFile();
    if (file) files.push(file);
  }
  return files;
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
 */
export function attachmentFrom(name: string, dataUrl: string): CaptureAttachment | null {
  const m = /^data:([^;,]+);base64,(.*)$/s.exec(dataUrl.trim());
  if (!m) return null;
  const [, mime, data] = m;
  if (!mime || !data) return null;
  const size = base64Bytes(data);
  if (size === 0 || size > PASTE_MAX_BYTES) return null;
  return { name, mime, data };
}

/** Read one pasted file into an attachment. Resolves `null` on a read error or a refused file. */
export function readAttachment(file: File, index: number): Promise<CaptureAttachment | null> {
  return new Promise(resolve => {
    const reader = new FileReader();
    reader.onerror = () => {
      resolve(null);
    };
    reader.onload = () => {
      resolve(
        typeof reader.result === 'string'
          ? attachmentFrom(pasteName(file, index), reader.result)
          : null,
      );
    };
    reader.readAsDataURL(file);
  });
}

/** Every image on a paste, read and named — the one call a component makes. */
export async function attachmentsFromPaste(
  data: DataTransfer | null | undefined,
  startIndex = 0,
): Promise<CaptureAttachment[]> {
  const files = imageFilesFrom(data);
  const read = await Promise.all(files.map((f, i) => readAttachment(f, startIndex + i)));
  return read.filter((a): a is CaptureAttachment => a !== null);
}

/** What the thumbnail's `src` needs: the data URL the bytes came in as, rebuilt. */
export const previewUrl = (a: CaptureAttachment): string => `data:${a.mime};base64,${a.data}`;
