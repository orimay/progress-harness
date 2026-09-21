import { RecordId, type Surreal } from 'surrealdb';
import type { AttachmentRecord, MessageRecord, TaskRecord } from './schema.ts';
import { shortId } from './schema.ts';

/**
 * `attachment` table write/read helpers — the images a user pastes into a capture box, and
 * anything else binary that arrives WITH an ask.
 *
 * WHERE THE BYTES LIVE IS A USER RULING (question `q9ia45k` on task `pq48wvnxk2it1h64f4v0`,
 * verbatim): _"SurrealDB is capable of storing files in DB. Not only in buckets, but also inline.
 * They are important context to questions, and must be processed accordingly. So LLM MUST be able
 * to see them. But, of course, they must be listed when LLM asks about them. All the findings
 * about them must be attached."_ — so the bytes go in the DATABASE, not into a loose file under
 * `.guide/` (which is what `MessageContextEntry.path` was sketched for and what no flow ever
 * wrote) and not into the task text as a data URI (a 2 MB screenshot would drown the ask the
 * triage lane has to read).
 *
 * They are stored base64 in a `string` field rather than SurrealDB's `bytes`: every door onto this
 * store — the JS SDK, the hooks' `curl` to `/sql`, and this CLI's own JSON argument — carries JSON
 * and nothing else, and base64 is the one encoding all three round-trip unchanged.
 *
 * DESCRIBE-ONCE, the same ruling's second half: an agent that opens an image writes down what it
 * got from it (`describeAttachment`), the description is stored NEXT TO the bytes, and every later
 * reader is handed the description first — re-opening the image only when that is not enough. That
 * is what `listing()` prints, and it is why the description is a field here instead of a note.
 */

/** Ceiling for one stored attachment, in decoded bytes. A screenshot is ~0.3–3 MB; this leaves
 *  room for a full-screen retina PNG while keeping a single row out of the tens of megabytes. */
export const ATTACHMENT_MAX_BYTES = 12 * 1024 * 1024;

/** What a caller hands in: the decoded size is derived, never trusted from the caller. */
export interface AttachmentInput {
  /** Display name (`clipboard.png` when the clipboard had no name). */
  name: string;
  /** MIME type as the source reported it (`image/png`, `image/jpeg`, …). */
  mime: string;
  /** The bytes, base64 — no `data:` prefix (strip it before calling; `parseDataUrl` does). */
  data: string;
}

/** Decoded byte length of a base64 payload, without decoding it. */
export function base64Bytes(data: string): number {
  const clean = data.replace(/\s/g, '');
  if (clean === '') return 0;
  const padding = clean.endsWith('==') ? 2 : clean.endsWith('=') ? 1 : 0;
  return Math.floor((clean.length * 3) / 4) - padding;
}

/**
 * Split a `data:` URL into the pair this module stores. Returns `null` for anything that is not a
 * base64 data URL — the webview sends exactly this shape, and a malformed one must be REFUSED
 * rather than stored as an image that will never open.
 */
export function parseDataUrl(url: string): null | { mime: string; data: string } {
  const m = /^data:([^;,]+);base64,(.*)$/s.exec(url.trim());
  if (!m) return null;
  const [, mime, data] = m;
  if (!mime || !data) return null;
  return { mime, data: data.replace(/\s/g, '') };
}

/** Human size for the listings an agent and the user both read. */
export function humanSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/**
 * Store one attachment and return its row. Throws on an oversized payload rather than writing a
 * row the store would then have to carry forever.
 */
export async function insertAttachment(
  db: Surreal,
  input: AttachmentInput,
): Promise<AttachmentRecord> {
  const data = input.data.replace(/\s/g, '');
  const size = base64Bytes(data);
  if (size === 0) throw new Error('insertAttachment: empty attachment');
  if (size > ATTACHMENT_MAX_BYTES) {
    throw new Error(
      `insertAttachment: ${humanSize(size)} exceeds the ${humanSize(ATTACHMENT_MAX_BYTES)} ceiling`,
    );
  }
  const [rows] = await db.query<[AttachmentRecord[]]>(
    'CREATE attachment SET name = $name, mime = $mime, data = $data, size = $size',
    {
      name: input.name.trim() || 'attachment',
      mime: input.mime.trim() || 'application/octet-stream',
      data,
      size,
    },
  );
  const row = rows?.[0];
  if (!row) throw new Error('insertAttachment: CREATE returned no row');
  return row;
}

/** Link already-stored attachments onto a message, appending to whatever it already carries. */
export async function attachToMessage(
  db: Surreal,
  message: RecordId<'message'>,
  attachments: RecordId<'attachment'>[],
): Promise<void> {
  if (attachments.length === 0) return;
  await db.query(
    'UPDATE $message SET attachments = array::union(attachments ?? [], $attachments)',
    { message, attachments },
  );
}

/** Store and link in one call — what a capture path wants. */
export async function captureAttachments(
  db: Surreal,
  message: RecordId<'message'>,
  inputs: AttachmentInput[],
): Promise<AttachmentRecord[]> {
  const rows: AttachmentRecord[] = [];
  for (const input of inputs) rows.push(await insertAttachment(db, input));
  await attachToMessage(
    db,
    message,
    rows.map(r => r.id),
  );
  return rows;
}

/** One attachment by its short id (the `att:<sid>` an agent reads off a listing). */
export async function attachmentBySid(db: Surreal, sid: string): Promise<AttachmentRecord | null> {
  const id = sid.replace(/^att(achment)?:/, '');
  const [rows] = await db.query<[AttachmentRecord[]]>('SELECT * FROM $id', {
    id: new RecordId('attachment', id),
  });
  return rows?.[0] ?? null;
}

/**
 * Record what an agent got out of an attachment, so the NEXT reader spends no tokens re-opening
 * it. Appends rather than overwrites when a description already exists: two lanes can each have
 * seen something the other did not.
 */
export async function describeAttachment(
  db: Surreal,
  sid: string,
  description: string,
): Promise<AttachmentRecord | null> {
  const existing = await attachmentBySid(db, sid);
  if (!existing) return null;
  const merged =
    existing.description && existing.description.trim() !== ''
      ? `${existing.description.trim()}\n${description.trim()}`
      : description.trim();
  const [rows] = await db.query<[AttachmentRecord[]]>(
    'UPDATE $id SET description = $description, described_at = time::now()',
    { id: existing.id, description: merged },
  );
  return rows?.[0] ?? null;
}

/** Every attachment linked to a message, oldest first. */
export async function attachmentsForMessage(
  db: Surreal,
  message: MessageRecord,
): Promise<AttachmentRecord[]> {
  const ids = message.attachments ?? [];
  if (ids.length === 0) return [];
  const [rows] = await db.query<[AttachmentRecord[]]>(
    'SELECT * FROM $ids ORDER BY created_at ASC',
    { ids },
  );
  return rows ?? [];
}

/**
 * Every attachment reachable from a task: the ones on the messages it was extracted from. A task
 * owns no bytes of its own — the image arrived WITH an ask, and the ask is the message — so this
 * is the read every task-facing surface uses.
 */
export async function attachmentsForTask(
  db: Surreal,
  task: TaskRecord,
): Promise<AttachmentRecord[]> {
  const messages = task.messages ?? [];
  if (messages.length === 0) return [];
  const [rows] = await db.query<[AttachmentRecord[]]>(
    'SELECT * FROM attachment WHERE id IN (SELECT VALUE attachments FROM $messages).flatten() ' +
      'ORDER BY created_at ASC',
    { messages },
  );
  return rows ?? [];
}

/**
 * An attachment row read WITHOUT its bytes. Every surface that only LISTS attachments wants this:
 * `data` is up to 12 MB of base64 per row, and a listing never looks at it.
 */
export type AttachmentMeta = Omit<AttachmentRecord, 'data'>;

/** The two fields of a message the task→attachment walk needs. */
export type MessageAttachments = Pick<MessageRecord, 'attachments' | 'id'>;

/**
 * `attachmentsForTask`, done over rows ALREADY READ instead of over a query — the fold the board
 * uses, where the tasks, the messages and the attachments all came back inside one transaction and
 * a per-task round trip would be one query per row on screen.
 *
 * Same SET as `attachmentsForTask` for each task — the attachments of every message it was filed
 * from, each file ONCE even when two of its messages point at it — keyed by `task.id.toString()`.
 * A task with none is absent from the map rather than present with an empty array, which is what
 * lets a caller paint no heading at all.
 *
 * ORDER IS CAPTURE ORDER, and deliberately not the timestamp's. `created_at` TIES: images pasted
 * into one box are stored in the same instant, so ordering by it leaves their sequence to the
 * statement's own tie-break (`attachmentsForTask` scans the table, so that tie-break is record-id
 * order — effectively random). Walking the refs instead — the task's messages in order, then each
 * message's `attachments` in order — reproduces the order the person pasting them saw, which is
 * the only order that means anything to the reader of a list of screenshots.
 */
export function foldTaskAttachments(
  tasks: TaskRecord[],
  messages: MessageAttachments[],
  attachments: AttachmentMeta[],
): Map<string, AttachmentMeta[]> {
  const refsOf = new Map<string, string[]>();
  for (const message of messages)
    refsOf.set(
      message.id.toString(),
      (message.attachments ?? []).map(ref => ref.toString()),
    );
  const byId = new Map<string, AttachmentMeta>();
  for (const row of attachments) byId.set(row.id.toString(), row);

  const found = new Map<string, AttachmentMeta[]>();
  for (const task of tasks) {
    const seen = new Set<string>();
    const rows: AttachmentMeta[] = [];
    for (const message of task.messages ?? []) {
      for (const ref of refsOf.get(message.toString()) ?? []) {
        if (seen.has(ref)) continue;
        seen.add(ref);
        const row = byId.get(ref);
        // A ref with no row is a file the caller did not read, or one deleted under it. Skipped,
        // never a placeholder: naming a file nobody can open is worse than not naming it.
        if (row) rows.push(row);
      }
    }
    if (rows.length > 0) found.set(task.id.toString(), rows);
  }
  return found;
}

/**
 * How to invoke this CLI, as the caller actually reached it. The listing tells an agent how to
 * OPEN a file, and `guide` is only right when the shim is on PATH — in the running system a lane
 * invokes `vpx bun <repo>/packages/guide-cli/src/index.ts`, and a brief that says `guide` there
 * sends it to the VSCode harness build instead (which silently does something else).
 */
export function cliInvocation(): string {
  const entry = process.argv[1] ?? '';
  return entry.endsWith('index.ts') ? `vpx bun ${entry}` : 'guide';
}

/**
 * The block every reader prints: one line per attachment, DESCRIPTION FIRST where there is one,
 * plus the command that writes the bytes to a file so they can actually be opened. Empty string
 * when there is nothing attached, so a caller can print it unconditionally.
 */
export function attachmentListing(rows: AttachmentRecord[]): string {
  if (rows.length === 0) return '';
  const cmd = cliInvocation();
  const lines = [
    `Attachments (${rows.length}) — DESCRIPTION FIRST: re-open the file only when the description`,
    '  does not answer what you need (that is the point of storing it).',
  ];
  for (const row of rows) {
    const sid = shortId(row.id);
    lines.push(`  att:${sid}  ${row.name} (${row.mime}, ${humanSize(row.size)})`);
    const described = (row.description ?? '').trim();
    if (described === '') {
      lines.push('    not described yet — open it, then record what you saw:');
      lines.push(`      ${cmd} attachment describe ${sid} "<everything you got from it>"`);
    } else {
      for (const line of described.split('\n')) lines.push(`    ${line}`);
    }
    lines.push(`    open: ${cmd} attachment open ${sid} --out <path>   (then Read that path)`);
  }
  return lines.join('\n');
}
