import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { readLocalImage } from './local-image.ts';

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
