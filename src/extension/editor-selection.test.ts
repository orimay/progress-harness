import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { WebviewIntent } from '../shared/protocol.ts';
import {
  type EditorSelection,
  MAX_SELECTION_CHARS,
  selectionContext,
  selectionLabel,
  selectionView,
  withEditorSelection,
} from './editor-selection.ts';

/**
 * THE EDITOR SELECTION AS EXTRA CONTEXT (task 1xhfpl9zv7hlwy99znyp). The switch lives in the
 * window, off by default (user note dx79a93e); the host folds the selection into an intent's words
 * only when the intent says `withSelection: true`.
 */
const SEL: EditorSelection = {
  path: 'src/a.ts',
  startLine: 10,
  endLine: 12,
  text: 'const a = 1;\nconst b = 2;\nconst c = 3;',
};

const TEXT_INTENTS: WebviewIntent[] = [
  { type: 'createTask', ask: 'fix the header' },
  { type: 'parkAnswer', taskId: 't1', questionId: 'q1', answer: 'use option B' },
  { type: 'addTaskContext', taskId: 't1', note: 'this is the broken bit' },
  { type: 'followUpNote', noteId: 'n1', ask: 'and this one?' },
  { type: 'createTaskFromNote', noteId: 'n1', ask: 'do it here' },
];

const wordsOf = (msg: WebviewIntent): string => {
  switch (msg.type) {
    case 'createTask':
    case 'followUpNote':
    case 'createTaskFromNote':
      return msg.ask;
    case 'parkAnswer':
      return msg.answer;
    case 'addTaskContext':
      return msg.note;
    default:
      throw new Error(`not a text intent: ${msg.type}`);
  }
};

describe('off — the default — changes nothing', () => {
  it.each(TEXT_INTENTS.map(m => [m.type, m] as const))(
    '%s without the flag is returned as the same object, even with a selection',
    (_type, msg) => {
      expect(withEditorSelection(msg, SEL)).toBe(msg);
    },
  );

  it.each(TEXT_INTENTS.map(m => [m.type, m] as const))(
    '%s with the flag but nothing selected is returned as the same object',
    (_type, msg) => {
      const flagged = { ...msg, withSelection: true } as WebviewIntent;
      expect(withEditorSelection(flagged, null)).toBe(flagged);
    },
  );

  it('an intent that carries no words is never touched', () => {
    const msg: WebviewIntent = { type: 'discardTask', taskId: 't1' };
    expect(withEditorSelection(msg, SEL)).toBe(msg);
  });
});

describe('on, with a selection — file, line range and text follow the user words', () => {
  it.each(TEXT_INTENTS.map(m => [m.type, m] as const))('%s', (_type, msg) => {
    const out = wordsOf(withEditorSelection({ ...msg, withSelection: true } as WebviewIntent, SEL));
    const typed = wordsOf(msg);
    expect(out.startsWith(`${typed}\n\n`)).toBe(true);
    expect(out).toContain('Selected in the editor — src/a.ts:10-12:');
    expect(out).toContain(SEL.text);
  });

  it('a Make-a-task press with an empty box sends the selection alone', () => {
    const out = withEditorSelection(
      { type: 'createTaskFromNote', noteId: 'n1', ask: '', withSelection: true },
      SEL,
    );
    expect(wordsOf(out)).toBe(selectionContext(SEL));
  });
});

describe('the block', () => {
  it('names one line without a range', () => {
    expect(selectionLabel({ ...SEL, endLine: 10 })).toBe('src/a.ts:10');
  });

  it('fences with more backticks than the text holds', () => {
    const block = selectionContext({ ...SEL, text: 'a ``` b' });
    expect(block.split('\n')[1]).toBe('````');
    expect(block.split('\n').at(-1)).toBe('````');
  });

  it('cuts a huge selection and says so', () => {
    const block = selectionContext({ ...SEL, text: 'x'.repeat(MAX_SELECTION_CHARS + 50) });
    expect(block).toContain('x'.repeat(MAX_SELECTION_CHARS));
    expect(block).not.toContain('x'.repeat(MAX_SELECTION_CHARS + 1));
    expect(block).toContain(`cut at ${MAX_SELECTION_CHARS} characters`);
  });

  it('the webview is told the name and size, never the text', () => {
    expect(selectionView(SEL)).toEqual({ label: 'src/a.ts:10-12', lines: 3 });
    expect(selectionView(null)).toBeNull();
  });
});

/** Source-level, because `index.ts` imports `vscode` (same shape as `add-context-intent.test.ts`). */
describe('host wiring', () => {
  const host = readFileSync(join(import.meta.dirname, 'index.ts'), 'utf8');

  it('every intent passes through the fold before it runs', () => {
    expect(host).toContain('await runIntent(context, sender, withEditorSelection(msg, editorSelection));');
  });

  it('tracks the selection from the editor, and tells a booting reader what it is', () => {
    expect(host).toContain('vscode.window.onDidChangeTextEditorSelection(');
    expect(host).toContain(
      "post(sender, { type: 'editorSelection', selection: selectionView(editorSelection) });",
    );
  });

  it('is not a global setting — the switch lives in the window (user note dx79a93e)', () => {
    const manifest = readFileSync(join(import.meta.dirname, '..', '..', 'package.json'), 'utf8');
    expect(manifest).not.toMatch(/progressHarness\.\w*[Ss]election/);
  });
});

describe('webview senders', () => {
  const component = (name: string) =>
    readFileSync(join(import.meta.dirname, '..', 'webview', 'components', name), 'utf8');

  it.each([
    ['TasksTab.vue', 1],
    ['TaskRow.vue', 2],
    ['QuestionsTab.vue', 1],
    ['AnswersTab.vue', 2],
  ] as const)('%s flags its %i text intent(s) through selectionFlag()', (file, count) => {
    expect(component(file).match(/\.\.\.selectionFlag\(\)/g)).toHaveLength(count);
  });

  it.each(['TasksTab.vue', 'TaskRow.vue', 'QuestionCard.vue', 'NoteCard.vue'])(
    '%s paints the toggle beside its box',
    file => {
      expect(component(file)).toContain('<SelectionToggle');
    },
  );
});
