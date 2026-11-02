import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { editorFileFor, readLocalImage } from './local-image.ts';

const dir = mkdtempSync(join(tmpdir(), 'local-image-'));
writeFileSync(join(dir, 'a.PNG'), Buffer.from([1, 2, 3]));
writeFileSync(join(dir, 'secret.txt'), 'no');

describe('readLocalImage', () => {
  it('reads an image file as base64 with its mime', async () => {
    expect(await readLocalImage(join(dir, 'a.PNG'))).toEqual({ mime: 'image/png', data: 'AQID' });
  });
  it('refuses a non-image, a relative path and a missing file', async () => {
    await expect(readLocalImage(join(dir, 'secret.txt'))).rejects.toThrow(/not a local image/);
    await expect(readLocalImage('a.png')).rejects.toThrow(/not a local image/);
    await expect(readLocalImage(join(dir, 'gone.png'))).rejects.toThrow(/no image file/);
  });
});

describe('editorFileFor', () => {
  it('opens a named local image where it lives, ~ expanded', async () => {
    expect(await editorFileFor({ name: 'a', path: join(dir, 'a.PNG') }, dir)).toBe(join(dir, 'a.PNG'));
    expect(await editorFileFor({ name: 'a', path: '~/x.png' }, dir)).toBe(join(homedir(), 'x.png'));
  });
  it('writes shown bytes to a file named after the attachment', async () => {
    const file = await editorFileFor({ name: '../clip 1.mp4', src: 'data:video/mp4;base64,AQID' }, dir);
    expect(file.startsWith(dir)).toBe(true);
    expect(file.endsWith('clip 1.mp4')).toBe(true);
    expect([...readFileSync(file)]).toEqual([1, 2, 3]);
  });
  it('refuses a non-image path and a src that is not a data: URL', async () => {
    await expect(editorFileFor({ name: 's', path: join(dir, 'secret.txt') }, dir)).rejects.toThrow(/not a local image/);
    await expect(editorFileFor({ name: 's', src: 'https://x/y.png' }, dir)).rejects.toThrow(/data: URL/);
  });
});
