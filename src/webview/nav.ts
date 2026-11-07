/**
 * WHERE THE PANEL IS LOOKING — the two pieces of view state more than one component has an opinion
 * about: which tab is open, and which task the user was sent to.
 *
 * It is a module-level store (the smallest thing that does the job — no Pinia dependency for two
 * refs) rather than props threaded down, because the components that MOVE the view are nowhere near
 * the component that owns the tabs: a worker row on the Board and a line in the activity feed both
 * say "open the task this is about", and neither is a child of the tab strip.
 *
 * The open tab, and the task a link opened, are PER FOLDER: switching folders shows the ones that
 * folder was last on (`showFolder`), and the host keeps them so a reloaded window reopens there.
 */
import { ref } from 'vue';

export const TAB_NAMES = ['board', 'questions', 'answers', 'findings', 'tasks', 'all', 'guidance', 'recipes', 'skills', 'profiles'] as const;
export type TabName = (typeof TAB_NAMES)[number];

/** The tab currently painted. */
export const activeTab = ref<TabName>('board');

/**
 * The task the user was just sent to, by SHORT id — the id every board row is keyed by. The Tasks
 * tab expands it and scrolls it into view; it stays set so the row keeps its highlight while the
 * user reads it, and is cleared by the next navigation.
 */
export const focusedTaskId = ref<null | string>(null);

/** The open question the reader is sent to on the Questions tab; its card scrolls in and takes focus. */
export const focusedQuestionId = ref<null | string>(null);

/** The answer the reader is sent to on the Answers tab (a follow-up's "Open that answer"). */
export const focusedNoteId = ref<null | string>(null);

/** The question a task link was followed FROM, so the Tasks tab can offer the way back to it. */
export const returnToQuestion = ref<null | { id: string; ask: string }>(null);

/** "Show me this task": the one action every task link performs. */
export function openTask(taskId: string): void {
  focusedTaskId.value = taskId;
  activeTab.value = 'tasks';
  returnToQuestion.value = null;
}

/** A task link on a question card: the same navigation, remembering the question to come back to. */
export function openTaskFromQuestion(taskId: string, question: { id: string; ask: string }): void {
  openTask(taskId);
  returnToQuestion.value = { id: question.id, ask: question.ask };
}

/** Show one question on the Questions tab. */
export function openQuestion(questionId: string): void {
  focusedTaskId.value = null;
  returnToQuestion.value = null;
  focusedQuestionId.value = questionId;
  activeTab.value = 'questions';
}

/** Show one answer on the Answers tab. */
export function openNote(noteId: string): void {
  focusedTaskId.value = null;
  returnToQuestion.value = null;
  focusedQuestionId.value = null;
  focusedNoteId.value = noteId;
  activeTab.value = 'answers';
}

/** Move to a tab by hand (the tab strip). Drops any focused task — that navigation is over. */
export function openTab(tab: TabName): void {
  if (tab !== 'tasks') focusedTaskId.value = null;
  returnToQuestion.value = null;
  focusedQuestionId.value = null;
  focusedNoteId.value = null;
  activeTab.value = tab;
}

/** Where each folder was last, this session — its tab and the task a link opened in it — ahead of
 *  the host's stored one, which only arrives with its next push. */
const placeByFolder = new Map<string, { tab: TabName; task: null | string }>();
let shownFolder: string | undefined;

/**
 * The board now shows `root`: open the tab and linked task that folder was last on — this
 * session's, else `stored` (the host's, kept across a reload), else the Board.
 */
export function showFolder(root: string, stored?: { view?: string; task?: string }): void {
  if (root === shownFolder) return;
  if (shownFolder !== undefined) placeByFolder.set(shownFolder, { tab: activeTab.value, task: focusedTaskId.value });
  shownFolder = root;
  const view = stored?.view ?? '';
  const known = (TAB_NAMES as readonly string[]).includes(view) ? (view as TabName) : 'board';
  const place = placeByFolder.get(root) ?? { tab: known, task: stored?.task ?? null };
  activeTab.value = place.tab;
  focusedTaskId.value = place.tab === 'tasks' ? place.task : null;
  focusedQuestionId.value = null;
  focusedNoteId.value = null;
  returnToQuestion.value = null;
}

/** Forget every folder's tab — for tests. */
export function resetFolderTabs(): void {
  placeByFolder.clear();
  shownFolder = undefined;
  activeTab.value = 'board';
  focusedTaskId.value = null;
  focusedQuestionId.value = null;
  focusedNoteId.value = null;
  returnToQuestion.value = null;
}
