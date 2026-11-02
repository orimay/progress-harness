import { send } from './bridge.ts';

/**
 * ONE INLINE IMAGE OR VIDEO, FULL SIZE, IN THE EDITOR AREA.
 *
 * USER, 2026-11-02: _"i must be able to click an image and see it open in full in code window,
 * where sources show up. Same for videos and other inlined files"_. The cards paint capped copies;
 * a click hands the host either the bytes already on screen (`src`, a `data:` URL — no second
 * fetch) or the local path a question named, and the host opens that file with `vscode.open`.
 */
export function openInEditor(file: { name: string; src?: string; path?: string; alt?: string }): void {
  send({ type: 'openInEditor', name: file.name, src: file.src, path: file.path });
}
