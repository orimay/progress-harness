import { computed, ref } from 'vue';
import type { ActivityEvent, BoardAutoRevision, HostMessage } from '../shared/protocol.ts';
import { sendTracked } from './bridge.ts';

/**
 * AUTOMATIC RECIPE REVISIONS, as activity-feed lines: an intent out, an `autoRevisions` frame back.
 * A revision a failing check drove is `loud`, so the feed paints it as a warning.
 */
export const autoRevisions = ref<BoardAutoRevision[]>([]);

export function loadAutoRevisions(): void {
  void sendTracked({ type: 'loadAutoRevisions' }).catch(() => {});
}

/** Feed every host frame here. Only an `autoRevisions` frame is taken. */
export function acceptAutoRevisions(frame: HostMessage): boolean {
  if (frame.type !== 'autoRevisions') return false;
  autoRevisions.value = frame.revisions;
  return true;
}

export const autoRevisionEvents = computed<ActivityEvent[]>(() =>
  autoRevisions.value.map(r => ({
    id: `recipe:${r.scope}\u0000${r.op}@${r.version}`,
    at: r.at,
    kind: 'recipe',
    loud: r.failed,
    text: `${r.failed ? '**Check failed** — ' : ''}recipe \`${r.op}\` revised to v${r.version}: ${r.reason}`,
  })),
);
