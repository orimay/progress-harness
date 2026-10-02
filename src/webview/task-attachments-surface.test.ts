import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { humanSize } from './paste-images.ts';
import {
  ATTACHMENT_LOADING_TITLE,
  ATTACHMENT_UNDESCRIBED_TITLE,
  attachmentAltText,
  attachmentHandleTitle,
  attachmentKindTitle,
  attachmentPreviewFailedTitle,
  attachmentPreviewTitle,
  ATTACHMENTS_TITLE,
} from './useBoard.ts';

/**
 * THE FILES ON A TASK ARE ON THE TASK CARD.
 *
 * USER REPORT, 2026-09-21: "task view doesn't show all the relevant things — context added,
 * attachments, message that caused it, questions and answers". This file is the attachments half:
 * a screenshot pasted into the capture box is stored in the tracker database (user ruling
 * `q9ia45k`) and was listed only by `guide attachment list` in a terminal, so a task whose whole
 * point was an image read on the board as a task with no image at all.
 *
 * The Vue component is not mounted here (see vitest.config.ts: the webview is proven in a real
 * browser against `dist/web/preview.html`). What this pins is the seam a browser run cannot fail on
 * later without somebody noticing — every place the attachments have to be named for them to reach
 * the screen, and the one rule that keeps the board cheap: the BYTES never travel.
 */

const root = resolve(import.meta.dirname, '../..');
const read = (rel: string): string => readFileSync(resolve(root, rel), 'utf8');

/** A tooltip has to be a sentence that explains, not a restatement of the label. */
const explains = (label: string, title: string) => {
  expect(title.trim().length, `"${label}" has an empty explanation`).toBeGreaterThan(24);
  expect(title.trim().toLowerCase()).not.toBe(label.trim().toLowerCase());
};

describe('the snapshot carries the files, never the bytes', () => {
  const protocol = read('src/shared/protocol.ts');

  it('names each file, its kind, its size and what an earlier reader made of it', () => {
    expect(protocol).toContain('export interface BoardTaskAttachment');
    for (const field of ['id: string;', 'name: string;', 'mime: string;', 'size: number;'])
      expect(protocol).toContain(field);
    expect(protocol).toMatch(/description\?: string;/);
    expect(protocol).toMatch(/attachments\?: BoardTaskAttachment\[\];/);
  });

  it('has NO bytes field on it, and the read that fills it omits them', () => {
    // One stored file runs to 12 MB and this snapshot is re-sent on every tracker change, so the
    // base64 must not be able to get onto it even by accident.
    const shape = /export interface BoardTaskAttachment \{[\s\S]*?\n\}/.exec(protocol)?.[0] ?? '';
    expect(shape).not.toMatch(/\bdata\b/);
    expect(read('src/tracker/db/board-read.ts')).toContain('SELECT * OMIT data FROM $attRefs');
  });
});

describe('the host reads them with the rest of the board', () => {
  it('reads the files inside the ONE board transaction, not once per card', () => {
    // A per-task query would be one round trip per row on screen, and each would see a different
    // instant — the exact thing `readBoard` exists to prevent.
    const boardRead = read('src/tracker/db/board-read.ts');
    expect(boardRead).toContain("import { foldTaskAttachments } from './attachments.ts';");
    expect(boardRead).toContain('attachments: foldTaskAttachments(rows.live, rows.messages,');
  });

  it('treats a missing attachment row set as an unread board, like every other set', () => {
    // `ROW_SETS` is what turns "the query answered without them" into an error instead of a card
    // that quietly claims the task has no files.
    const boardRead = read('src/tracker/db/board-read.ts');
    const rowSets = /const ROW_SETS = \[[\s\S]*?\] as const;/.exec(boardRead)?.[0] ?? '';
    expect(rowSets).toContain("'messages'");
    expect(rowSets).toContain("'attachments'");
  });

  it('projects them onto the task, absent rather than empty', () => {
    const guide = read('src/extension/guide.ts');
    expect(guide).toContain('attachments: attachmentsOf(t, board.attachments),');
    // Absent, never `[]`: nearly every task in a real tracker carries no files, and none of them
    // may paint an "Attachments (0)" heading.
    expect(guide).toContain('if (rows.length === 0) return undefined;');
  });
});

describe('the task card paints them', () => {
  const row = read('src/webview/components/TaskRow.vue');

  it('gives the files their own counted section', () => {
    expect(row).toContain(':label="`Attachments (${props.task.attachments.length})`"');
    expect(row).toContain('v-if="props.task.attachments?.length"');
  });

  it('shows the name, the size and the id a command takes', () => {
    expect(row).toContain('{{ file.name }}');
    expect(row).toContain('humanSize(file.size)');
    expect(row).toContain('att:{{ file.id }}');
  });

  it('renders the description as markdown — it is prose an agent wrote', () => {
    expect(row).toContain('renderMarkdown(file.description)');
  });

  it('says in WORDS that nobody has opened a file yet, instead of leaving a blank', () => {
    expect(row).toContain('not described yet');
    expect(row).toContain('ATTACHMENT_UNDESCRIBED_TITLE');
  });

  it('explains every label it paints', () => {
    explains('Attachments', ATTACHMENTS_TITLE);
    explains('att:q1x8wd2m', attachmentHandleTitle('q1x8wd2m'));
    explains('278 KB', attachmentKindTitle('image/png', '278 KB'));
    explains('not described yet', ATTACHMENT_UNDESCRIBED_TITLE);
    // The handle tooltip has to carry the command, or the id is a label with nowhere to go.
    expect(attachmentHandleTitle('q1x8wd2m')).toContain('guide attachment open q1x8wd2m');
  });

  it('formats the size with the webview’s own formatter, not a second one', () => {
    expect(row).toContain("import { humanSize } from '../paste-images';");
    expect(humanSize(284_517)).toBe('278 KB');
  });
});

describe('the preview fixture', () => {
  const fixture = read('src/webview/preview/snapshot.js');

  it('carries one described file and one nobody has opened, so the browser run has both', () => {
    expect(fixture).toContain('attachments: [');
    expect(fixture).toContain("name: 'board-model-picker.png'");
    expect(fixture).toContain("name: 'clipboard-2.png'");
    // The second one must have NO description — that is the whole point of it being there. Read to
    // the end of ITS object, not to the end of the array: the array carries a third file now.
    const second = fixture.slice(fixture.indexOf("name: 'clipboard-2.png'"));
    expect(second.slice(0, second.indexOf('},'))).not.toContain('description:');
  });

  it('carries a VIDEO too, so the browser run exercises both preview elements', () => {
    // `<img>` and `<video>` are two branches; a fixture of images alone proves one of them.
    expect(fixture).toContain("mime: 'video/mp4'");
    expect(fixture).toContain("name: 'board-freeze.mp4'");
  });
});

/**
 * THE BYTES, FETCHED ONE FILE AT A TIME.
 *
 * USER REPORT, 2026-09-22: _"images/videos are not inlined"_. The card named a screenshot and
 * showed everything about it except the screenshot. The fix cannot be "put the data on the
 * snapshot" — that is the rule the whole section above exists to keep — so it is a request per
 * file, answered by its own frame, made only for a card somebody expanded.
 */
describe('a card asks for the file it is showing', () => {
  const protocol = read('src/shared/protocol.ts');

  it('has an intent that names ONE attachment, and a frame that answers it', () => {
    expect(protocol).toContain("{ type: 'loadAttachment'; attachmentId: string }");
    expect(protocol).toContain("{ type: 'attachment'; id: string; mime: string; data: string }");
  });

  it('carries no error field on the frame — a refusal is an intent failure like any other', () => {
    // Two ways to say "this file could not be read" is one more than the board can act on.
    const frame = /\{ type: 'attachment';[^}]*\}/.exec(protocol)?.[0] ?? '';
    expect(frame).not.toContain('error');
  });

  it('is served by the host out of the tracker, and a missing row THROWS', () => {
    const host = read('src/extension/index.ts');
    expect(host).toContain("case 'loadAttachment':");
    expect(host).toContain('async function sendAttachment(');
    expect(host).toContain('attachmentBySid(await connectGuide(), attachmentId)');
    expect(host).toContain('if (!row) throw new Error(`no attachment att:${attachmentId}');
    expect(host).toContain("post(sender, { type: 'attachment', id: attachmentId,");
  });

  it('lets a data: URL through the webview CSP for BOTH elements', () => {
    // `img-src` already carried `data:`; without the same on `media-src` a video preview is
    // blocked by the policy and shows an empty player with no error anywhere.
    const host = read('src/extension/index.ts');
    expect(host).toContain('`img-src ${webview.cspSource} data:`');
    expect(host).toContain('`media-src ${webview.cspSource} data:`');
  });

  it('reaches the store through App.vue, beside the board frames', () => {
    const app = read('src/webview/App.vue');
    expect(app).toContain("import { acceptMedia } from './attachment-media';");
    expect(app).toContain('acceptMedia(ev.data);');
  });
});

describe('the card paints the file itself', () => {
  const row = read('src/webview/components/TaskRow.vue');

  it('renders an image as an <img> and a video as a <video>', () => {
    expect(row).toContain("previewKind(file.mime) === 'image' && mediaReady(file.id)");
    expect(row).toContain("previewKind(file.mime) === 'video' && mediaReady(file.id)");
    expect(row).toContain(':src="mediaSrc(file.id)"');
    expect(row).toContain('controls');
  });

  it('keeps the name, size and att:<id> chip — the preview is added, never a replacement', () => {
    // The id is how every `guide attachment …` command addresses the file; a picture is not a
    // handle, and a reader quoting one at an agent still needs it.
    expect(row).toContain('{{ file.name }}');
    expect(row).toContain('att:{{ file.id }}');
  });

  it('names the image for a reader who cannot see it', () => {
    expect(row).toContain(':alt="attachmentAltText(file.name, file.description)"');
    expect(attachmentAltText('clipboard-2.png')).toContain('clipboard-2.png');
    expect(attachmentAltText('clipboard-2.png', 'The board with the lane open')).toBe(
      'The board with the lane open',
    );
  });

  it('says waiting and failing in WORDS, not as a blank space', () => {
    expect(row).toContain('loading the {{ previewKind(file.mime) }}…');
    expect(row).toContain('cannot be shown — {{ mediaMessage(file.id) }}');
    explains('loading the image…', ATTACHMENT_LOADING_TITLE);
    explains('cannot be shown', attachmentPreviewFailedTitle('no attachment att:q1x8wd2m'));
    explains('board-model-picker.png', attachmentPreviewTitle('board-model-picker.png', 'image'));
  });

  it('asks for the bytes only for a card that is OPEN', () => {
    // A board can hold dozens of tasks carrying a megabyte each; fetching for collapsed cards
    // pulls all of it through the port for rows nobody looked at.
    expect(row).toContain('() => (open.value ? (props.task.attachments ?? []) : []),');
    expect(row).toContain('if (previewKind(file.mime)) requestMedia(file.id);');
  });
});

describe('the preview harness answers like the host', () => {
  it('serves real encoded bytes for every id the fixture names', () => {
    const media = read('src/webview/preview/sample-media.js');
    const fixture = read('src/webview/preview/snapshot.js');
    for (const id of ['q1x8wd2m0kbe7t5rn9av', '4zpk60s1uhmf3y8qwdla', '7mv3b91qxc4te0dshzpn']) {
      expect(fixture).toContain(id);
      expect(media).toContain(id);
    }
    expect(media).toContain("mime: 'video/mp4'");
  });

  it('answers the intent instead of only recording it', () => {
    const html = read('src/webview/preview/preview.html');
    expect(html).toContain("if (m.type === 'loadAttachment') answerAttachment(m);");
    expect(html).toContain("type: 'attachment'");
    // An unknown id fails the intent, the same way the host does — that is what paints the chip.
    expect(html).toContain("type: 'intentFailed'");
    expect(html).toContain('<script src="./sample-media.js"></script>');
  });
});
