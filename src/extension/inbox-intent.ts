import type { WebviewIntentBody } from '../shared/protocol.ts';

/**
 * THE USER'S MOVES ON AN UNTRIAGED MESSAGE, as the tracker's `inbox` page takes them.
 *
 * Kept out of `index.ts` (which imports `vscode`) so a test can hand the exact payload the host
 * sends to the real page. `fromUser` is required on every one: the page refuses a write without it.
 */
export type InboxIntent = Extract<
  WebviewIntentBody,
  { type: 'editMessage' | 'releaseMessage' | 'takeOverMessage' | 'deleteMessage' }
>;

export function inboxPayload(intent: InboxIntent): string {
  const body = (() => {
    switch (intent.type) {
      case 'editMessage':
        return {
          edit: intent.messageId,
          text: intent.text,
          ...(intent.release === true ? { release: intent.messageId } : {}),
        };
      case 'takeOverMessage':
        return { takeover: intent.messageId };
      case 'releaseMessage':
        return { release: intent.messageId };
      case 'deleteMessage':
        return { delete: intent.messageId, confirm: true };
    }
  })();
  return JSON.stringify({ page: 'inbox', ...body, fromUser: true });
}

/** The activity-feed line for the move, in the words the other dashboard writes use. */
export function inboxActivity(intent: InboxIntent): string {
  switch (intent.type) {
    case 'editMessage':
      return intent.release === true
        ? `you edited message msg:${intent.messageId} and sent it back to triage`
        : `you edited message msg:${intent.messageId}`;
    case 'takeOverMessage':
      return `you took message msg:${intent.messageId} over from triage — held until you send it back`;
    case 'releaseMessage':
      return `you sent message msg:${intent.messageId} back to triage`;
    case 'deleteMessage':
      return `you deleted message msg:${intent.messageId}`;
  }
}
