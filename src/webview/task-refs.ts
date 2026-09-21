/**
 * `task:<id>` IN PROSE IS A LINK.
 *
 * The short id is how workers and the user quote tasks to each other, so it turns up inside the
 * tracker's own words everywhere the board paints them — a question's ask, a line in the activity
 * feed, a work-log entry, a task body. Every one of those was twenty characters of plain text the
 * reader had to match against a row by hand (user report, 2026-09-17).
 *
 * It is done in the MARKDOWN layer, not in the four components, because all four already render
 * through `renderMarkdown` — one place to change, and no surface can be forgotten. The markup is a
 * plain `<button>` carrying the id rather than a Vue component: `v-html` output is raw DOM and
 * cannot hold a listener, so ONE delegated handler on the app root turns a click on any of them
 * into the same `openTask` every hand-written task link performs.
 *
 * A reference the Tasks tab CANNOT paint is left unclickable. The tab holds this folder's
 * unfinished tasks, so most references in old work logs point at tasks that have left it, and a
 * link that lands on a list without the row is worse than no link (the same ruling as the task chip
 * on a worker row — see `worker-task-link.test.ts`).
 */
import { board } from './board-store.ts';
import { openTask } from './nav.ts';
import { taskLinkTitle } from './useBoard.ts';

/** A tracker short id as SurrealDB mints it: twenty lowercase alphanumerics. */
const TASK_REF = /\btask:([0-9a-z]{20})\b/g;

/** The attribute the delegated handler reads the id back out of. */
const REF_ATTR = 'data-task-ref';

function escAttr(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/** Why this particular reference is not a link, in the reader's words rather than a dead click. */
function offBoardRefTitle(taskId: string): string {
  return (
    `Task ${taskId} is not on the Tasks tab: that list holds this folder’s unfinished tasks, and ` +
    'this one is either finished, archived, or from another tracker.'
  );
}

/**
 * Turn every task reference in an ALREADY-ESCAPED html fragment into a link. Called at the end of
 * the markdown inline pass, so it also catches references written inside backticks — which is how
 * workers habitually quote a handle.
 */
export function linkifyTaskRefs(html: string): string {
  return html.replace(TASK_REF, (whole, id: string) => {
    const task = board.value.tasks.find(t => t.id === id);
    if (!task)
      return `<span class="task-ref-off" title="${escAttr(offBoardRefTitle(id))}">${whole}</span>`;
    const title = escAttr(taskLinkTitle(id, task.summary));
    return `<button type="button" class="task-ref" ${REF_ATTR}="${id}" title="${title}">${whole}</button>`;
  });
}

/** The task a click landed on, or null when it landed on ordinary prose. */
export function taskRefFromEvent(ev: MouseEvent): null | string {
  const el = (ev.target as Element | null)?.closest?.(`[${REF_ATTR}]`);
  return el?.getAttribute(REF_ATTR) ?? null;
}

/** The app root's click handler: one listener for every reference the board has ever painted. */
export function handleTaskRefClick(ev: MouseEvent): void {
  const taskId = taskRefFromEvent(ev);
  if (taskId) openTask(taskId);
}
