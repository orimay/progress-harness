/**
 * THE EDITOR SELECTION AS EXTRA CONTEXT — lines the user selected in a text editor, attached to
 * what they type into the board, the way Claude Code picks up a selection. Kept out of `index.ts`
 * so it can be tested without `vscode`.
 *
 * USER, 2026-09-26 (msg:7txqe5riecx650t2s3xh): _"make it possible to provide extra context by
 * selecting lines in the editor … Togglable, of course, and off by default"_. And on the task
 * (note dx79a93e): the switch is NOT a global setting — it lives in the window, and the user flips
 * it when they want to pass a selection this time. So the webview owns the switch and says so per
 * intent (`withSelection`); an intent without the flag is returned untouched, which is the whole of
 * "off".
 */
import type { EditorSelectionView, WebviewIntent } from '../shared/protocol.ts';

/** The last non-empty selection the host saw in a text editor. */
export interface EditorSelection {
  /** Workspace-relative where possible — what a worker can open from the project root. */
  path: string;
  /** 1-based, inclusive. */
  startLine: number;
  endLine: number;
  text: string;
}

/**
 * The ceiling on attached text. The words travel to `capture-message` as ONE process argument, and
 * a whole-file select-all would otherwise ride along verbatim; the path and range still say where
 * the rest is.
 */
export const MAX_SELECTION_CHARS = 20_000;

/** `src/a.ts:10-20`, or `src/a.ts:10` for one line — the name the toggle paints. */
export function selectionLabel(sel: EditorSelection): string {
  const range = sel.startLine === sel.endLine ? `${sel.startLine}` : `${sel.startLine}-${sel.endLine}`;
  return `${sel.path}:${range}`;
}

/** What the webview is told: enough to show what would attach, never the text itself. */
export function selectionView(sel: EditorSelection | null): EditorSelectionView | null {
  return sel ? { label: selectionLabel(sel), lines: sel.endLine - sel.startLine + 1 } : null;
}

/** The block appended after the user's words. A fence longer than any backtick run in the text. */
export function selectionContext(sel: EditorSelection): string {
  const cut = sel.text.length > MAX_SELECTION_CHARS;
  const text = cut ? sel.text.slice(0, MAX_SELECTION_CHARS) : sel.text;
  const longest = Math.max(2, ...(text.match(/`+/g) ?? []).map(run => run.length));
  const fence = '`'.repeat(longest + 1);
  return [
    `Selected in the editor — ${selectionLabel(sel)}:`,
    fence,
    text,
    fence,
    ...(cut ? [`(cut at ${MAX_SELECTION_CHARS} characters — the rest is in the file)`] : []),
  ].join('\n');
}

/** The user's words, then the selection. Their words lead — `capture-message` judges the start. */
function append(words: string, sel: EditorSelection): string {
  const typed = words.trim();
  return typed === '' ? selectionContext(sel) : `${typed}\n\n${selectionContext(sel)}`;
}

/**
 * The intent with the selection folded into the text it carries — or the SAME object when the
 * webview did not ask for it or there is nothing selected.
 */
export function withEditorSelection(msg: WebviewIntent, sel: EditorSelection | null): WebviewIntent {
  if (!sel || !('withSelection' in msg) || msg.withSelection !== true) return msg;
  switch (msg.type) {
    case 'createTask':
    case 'createTaskFromNote':
    case 'followUpNote':
      return { ...msg, ask: append(msg.ask, sel) };
    case 'parkAnswer':
      return { ...msg, answer: append(msg.answer, sel) };
    case 'addTaskContext':
      return { ...msg, note: append(msg.note, sel) };
    default:
      return msg;
  }
}
