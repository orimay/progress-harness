import { ref } from 'vue';

/**
 * ONE IMAGE, FULL SIZE, OVER THE BOARD.
 *
 * USER, 2026-09-22, verbatim: _"attached images could live closer to input, with preview on
 * click"_. The card already paints the picture (`attachment-media.ts`), but it paints it CAPPED —
 * `max-h-64`, because a screenshot is wider than this panel and an uncapped one pushes the rest of
 * the task off the screen it was meant to explain. Capped, a screenshot of a board is legible as a
 * shape and unreadable as text, which is the one thing a reader opened it for.
 *
 * So the small copy stays where it is and a click opens the SAME bytes at full size. No second
 * fetch and no second source of truth: whoever opens one hands over the `src` already on screen.
 *
 * Module-level rather than component state, for the reason `attachment-media.ts` is: exactly one
 * image may be open over the panel at a time, and the surfaces that can open one (a task card's
 * attachments, a held question's file, a pasted thumbnail under the capture box) do not know about
 * each other. One `<ImagePreviewDialog>` mounted by `App.vue` reads this and is the only dialog.
 */

/** What the dialog needs to paint one image. Everything here is already on the screen that opened
 *  it — this is a hand-over, never a fetch. */
export interface PreviewImage {
  /** Named on the dialog, so a reader who opened one of several knows which one is up. */
  name: string;
  /** The `src` the small copy is already painting: a `data:` URL, never a request. */
  src: string;
  /** Said to a reader who cannot see it — the description an agent recorded, or the file's name. */
  alt: string;
}

const opened = ref<PreviewImage | null>(null);

/** The image over the board right now, or `null` when the board is clear. */
export const previewImage = opened;

/** Put one image up. Opening a second while the first is up REPLACES it: the dialog is modal, so
 *  there is no way to ask for one without the other being dismissed first anyway. */
export function openImagePreview(image: PreviewImage): void {
  opened.value = image;
}

/** Take it down — from the Close button, from `Esc`, from a click on the backdrop. */
export function closeImagePreview(): void {
  opened.value = null;
}
