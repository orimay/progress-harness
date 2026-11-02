import { ref } from 'vue';
import type { HostMessage } from '../shared/protocol.ts';
import { sendTracked } from './bridge.ts';

/**
 * THE PICTURE ITSELF, ON THE CARD.
 *
 * USER REPORT, 2026-09-22, verbatim: _"images/videos are not inlined"_. A screenshot pasted into
 * the capture box was listed on the task card as a name, a size and an `att:<id>` handle — the one
 * thing it was not was visible, and a task whose whole point is what is on screen is unreadable
 * that way.
 *
 * The bytes are NOT on the board snapshot and must not be: a stored file runs to 12 MB and the
 * snapshot is re-sent on every tracker change (`board-read.ts` reads `SELECT * OMIT data`, and
 * `BoardTaskAttachment` has no `data` field for them to land in). So they are fetched ONE FILE AT
 * A TIME, for a file a reader has actually opened a card to look at — `loadAttachment` out, an
 * `attachment` frame back — and held here until the panel is torn down.
 *
 * A module-level table rather than component state, for the same reason `boot.ts` is one: the same
 * file can be on screen in two places (the panel and the sidebar view both render task cards), and
 * neither should fetch 12 MB the other already has.
 */

/** What a MIME type can be shown as inline. `null` = nothing to paint; the chip says what it is. */
export type MediaKind = 'image' | 'video';

/**
 * One file's bytes, as the card sees them. `loading` is a state and not an absence on purpose:
 * "still coming" and "the host refused it" look identical otherwise, and only one of them is
 * worth waiting for.
 */
export type MediaState =
  | { status: 'failed'; message: string }
  | { status: 'loading' }
  | { status: 'ready'; src: string };

/** Which files this board paints inline. Everything else keeps the name-and-size chip alone. */
export function previewKind(mime: string): MediaKind | null {
  const type = mime.trim().toLowerCase();
  if (type.startsWith('image/')) return 'image';
  if (type.startsWith('video/')) return 'video';
  return null;
}

/** The `src` an `<img>`/`<video>` takes, from the two fields the frame carries. */
export function dataUrl(mime: string, data: string): string {
  return `data:${mime};base64,${data}`;
}

const states = ref<Record<string, MediaState>>({});

/** What the card paints for one file: `undefined` until somebody asks for it. */
export function mediaState(id: string): MediaState | undefined {
  return states.value[id];
}

/**
 * Ask for one file's bytes, at most once.
 *
 * Every later call for the same id is a no-op — including after a failure: a refusal here is a
 * missing row or a tracker that cannot be read, neither of which a re-render fixes, and retrying
 * per render would turn one bad id into a request loop.
 */
export function requestMedia(id: string): void {
  if (states.value[id]) return;
  set(id, { status: 'loading' });
  void sendTracked({ type: 'loadAttachment', attachmentId: id }).catch((err: unknown) => {
    set(id, { status: 'failed', message: err instanceof Error ? err.message : String(err) });
  });
}

/**
 * Feed every host frame here. Only an `attachment` is taken; the answer lands on the id the
 * request named, so a frame for a file nobody asked about is kept too — a second card mounting
 * later finds it already there.
 */
export function acceptMedia(frame: HostMessage): boolean {
  if (frame.type !== 'attachment') return false;
  set(frame.id, { status: 'ready', src: dataUrl(frame.mime, frame.data) });
  return true;
}

/** Test seam: back to a board that has fetched nothing. */
export function resetMedia(): void {
  states.value = {};
}

function set(id: string, state: MediaState): void {
  states.value = { ...states.value, [id]: state };
}

/**
 * IMAGE FILES A TEXT NAMES BY PATH. USER, 2026-11-02: a worker that could not attach its
 * screenshots listed them in the question as `~/focus-rs5-shots/*.png`, and the user had to open
 * each by hand to compare. Absolute or `~/` paths only, no spaces; each fetched as `file:<path>`.
 */
const IMAGE_PATH = /(?<![\w./~-])(?:~\/|\/)[^\s`'"()<>[\]]+\.(?:png|jpe?g|gif|webp|svg)\b/gi;

export function localImagePaths(text: string): string[] {
  return [...new Set(text.match(IMAGE_PATH) ?? [])];
}
