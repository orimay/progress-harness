import { describe, expect, it, vi } from 'vitest';
import type { BoardSnapshot, BoardTask } from '../shared/protocol.ts';
import { EMPTY_BOARD } from '../shared/empty-board.ts';
import { recipeChangeRequest } from '../shared/recipe-change.ts';

vi.stubGlobal('acquireVsCodeApi', () => ({ postMessage: () => undefined }));
const { recipeChangeStage } = await import('./recipes.ts');

const ask = recipeChangeRequest('guide:x', '/w', 'run lint');
const task = (state: BoardTask['state'], text = ask): BoardTask =>
  ({ id: 't1', ask: 'Revise guide', state, messages: [{ id: 'm1', text }] }) as BoardTask;
const board = (over: Partial<BoardSnapshot>): BoardSnapshot => ({ ...EMPTY_BOARD, ...over });

describe('where a recipe change asked in words has got to', () => {
  it('nothing asked = no stage', () => {
    expect(recipeChangeStage(board({}), 'guide:x')).toBeNull();
  });

  it('waits for triage while the words sit in the inbox', () => {
    const b = board({ inbox: [{ id: 'm1', text: ask, author: 'user', state: 'waiting' }] as BoardSnapshot['inbox'] });
    expect(recipeChangeStage(b, 'guide:x')).toEqual({ stage: 'triage' });
  });

  it('follows the task filed from the words', () => {
    expect(recipeChangeStage(board({ tasks: [task('open')] }), 'guide:x')).toEqual({ stage: 'queued', taskId: 't1' });
    expect(recipeChangeStage(board({ tasks: [task('in_progress')] }), 'guide:x')).toEqual({ stage: 'working', taskId: 't1' });
    expect(recipeChangeStage(board({ tasks: [task('validating')] }), 'guide:x')).toEqual({ stage: 'checking', taskId: 't1' });
    expect(recipeChangeStage(board({ tasks: [task('blocked')] }), 'guide:x')).toEqual({ stage: 'blocked', taskId: 't1' });
  });

  it('a finished task, or one about another recipe, is no stage', () => {
    expect(recipeChangeStage(board({ tasks: [task('done')] }), 'guide:x')).toBeNull();
    expect(recipeChangeStage(board({ tasks: [task('open')] }), 'guide:xy')).toBeNull();
    expect(recipeChangeStage(board({ tasks: [task('open', 'Change recipe guide:x by hand')] }), 'guide:x')).toBeNull();
  });
});
