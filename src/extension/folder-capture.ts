import { captureAttachments } from '../tracker/db/attachments.ts';
import { captureUserWords } from '../tracker/db/messages.ts';
import type { CaptureAttachment } from '../shared/protocol.ts';
import { connectGuide } from './guide.ts';

/**
 * FILE THE USER'S WORDS IN THE FOLDER THEY WERE TYPED IN. Every write goes through `root`'s own
 * connection: a root-less tracker call reaches whatever folder is active WHEN IT RUNS, and the user
 * may have switched tabs between pressing send and the write returning — which logged their text
 * under the other folder (msg:45hh7iiu1sm573p7czod). Pasted images hang on the message in the same
 * folder. The words go through the same rules as `guide capture-message` (`captureUserWords`).
 *
 * A failure to store an image does not lose the words — the capture already landed — so it is
 * handed back for the caller to report rather than thrown.
 */
export async function fileCapture(
  root: string,
  words: string,
  pasted: CaptureAttachment[],
): Promise<{ attachmentError?: unknown }> {
  const db = await connectGuide(root);
  const filed = await captureUserWords(db, words);
  if ('skipped' in filed || pasted.length === 0) return {};
  try {
    await captureAttachments(db, filed.message.id, pasted);
    return {};
  } catch (err) {
    return { attachmentError: err };
  }
}
