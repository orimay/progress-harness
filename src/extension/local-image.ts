import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, extname, isAbsolute, join } from 'node:path';

const MIME: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
};
const MAX_BYTES = 12 * 1024 * 1024;

/**
 * ONE LOCAL IMAGE A QUESTION NAMES BY PATH (`file:<path>` on `loadAttachment`). Image extensions
 * only, so the webview cannot read arbitrary files through it; `~/` is the user's home.
 */
export async function readLocalImage(path: string): Promise<{ mime: string; data: string }> {
  const full = path.startsWith('~/') ? join(homedir(), path.slice(2)) : path;
  const mime = MIME[extname(full).toLowerCase()];
  if (!mime || !isAbsolute(full)) throw new Error(`not a local image path: ${path}`);
  const info = await stat(full).catch(() => undefined);
  if (!info?.isFile()) throw new Error(`no image file at ${path}`);
  if (info.size > MAX_BYTES) throw new Error(`${path} is over 12 MB`);
  return { mime, data: (await readFile(full)).toString('base64') };
}

/**
 * THE FILE TO OPEN IN THE EDITOR for a click on an inline image or video (`openInEditor`). A path a
 * question named is opened where it lives (same image-only rule as above); bytes the board is
 * showing (`src`, a `data:` URL) are written to `dir` under the attachment's own name.
 */
export async function editorFileFor(
  file: { name: string; path?: string; src?: string },
  dir: string,
): Promise<string> {
  if (file.path !== undefined) {
    const full = file.path.startsWith('~/') ? join(homedir(), file.path.slice(2)) : file.path;
    if (!MIME[extname(full).toLowerCase()] || !isAbsolute(full)) throw new Error(`not a local image path: ${file.path}`);
    return full;
  }
  const match = /^data:[^;,]*;base64,(.*)$/s.exec(file.src ?? '');
  if (!match) throw new Error(`cannot open ${file.name}: not a data: URL`);
  await mkdir(dir, { recursive: true });
  const target = join(dir, basename(file.name) || 'attachment');
  await writeFile(target, Buffer.from(match[1], 'base64'));
  return target;
}
