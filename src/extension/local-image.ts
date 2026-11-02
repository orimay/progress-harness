import { readFile, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { extname, isAbsolute, join } from 'node:path';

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
