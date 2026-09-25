import type { WebviewIntentBody } from '../shared/protocol.ts';

/**
 * THE USER'S MOVES ON PARKED FINDINGS, as the tracker's `findings` page takes them.
 *
 * Kept out of `index.ts` (which imports `vscode`) so a test can hand the exact payload the host
 * sends to the real page. `fromUser` is required on every one: the page refuses a write without it,
 * because an agent approving its own finding would defeat the approval gate.
 */
export type FindingsIntent = Extract<
  WebviewIntentBody,
  {
    type:
      | 'approveFinding'
      | 'disapproveFinding'
      | 'dismissFinding'
      | 'editFinding'
      | 'holdFinding'
      | 'setFindingAutoaccept'
      | 'setFindingPolicy'
      | 'unholdFinding';
  }
>;

export function findingsPayload(intent: FindingsIntent): string {
  const body = (() => {
    switch (intent.type) {
      case 'approveFinding':
        return { approve: [intent.findingId] };
      case 'dismissFinding':
        return { dismiss: [intent.findingId], reason: 'dismissed from the dashboard by the user' };
      case 'disapproveFinding':
        return { disapprove: [intent.findingId] };
      case 'holdFinding':
        return { hold: [intent.findingId] };
      case 'unholdFinding':
        return { unhold: [intent.findingId] };
      case 'editFinding':
        return { edit: intent.findingId, text: intent.text, note: intent.note };
      case 'setFindingAutoaccept':
        return { autoaccept: intent.on };
      case 'setFindingPolicy':
        return { policy: intent.policy };
    }
  })();
  return JSON.stringify({ page: 'findings', ...body, fromUser: true });
}

/** The activity-feed line for the move, in the words the other dashboard writes use. */
export function findingsActivity(intent: FindingsIntent): string {
  switch (intent.type) {
    case 'approveFinding':
      return `you approved finding msg:${intent.findingId} — queued for triage`;
    case 'dismissFinding':
      return `you dismissed finding msg:${intent.findingId}`;
    case 'disapproveFinding':
      return `you took back your approval of finding msg:${intent.findingId} — out of triage, waiting again`;
    case 'holdFinding':
      return `you put finding msg:${intent.findingId} on hold`;
    case 'unholdFinding':
      return `you released finding msg:${intent.findingId} from hold — waiting again`;
    case 'editFinding':
      return `you edited finding msg:${intent.findingId}`;
    case 'setFindingAutoaccept':
      return intent.on
        ? 'you turned finding autoaccept on — new findings go straight to triage'
        : 'you turned finding autoaccept off — new findings wait for your approval';
    case 'setFindingPolicy':
      return intent.policy.trim() === ''
        ? 'you cleared the finding capture policy'
        : `you set the finding capture policy: ${intent.policy.trim()}`;
  }
}
