import { describe, expect, it } from 'vitest';
import type { LaneTask } from '../engine/lane-pool.ts';
import type { ReviewPlan } from '../engine/resolution-review.ts';
import { makeResolutionReviewer, makeWeaver } from './weave-review.ts';

const tasks: LaneTask[] = [
  { id: 'task:aaa', tags: [], acs: ['login keeps session'] },
  { id: 'task:bbb', tags: [], acs: ['logout clears cookie'] },
];
const plan: ReviewPlan = {
  judge: [{ task: 'task:bbb', ac: 1, text: 'logout clears cookie' }],
  rerun: [],
  promoted: [],
  blocked: [],
};

describe('weaver', () => {
  it('runs one agent in the space with every task, the paths and the gaps', async () => {
    const calls: { brief: string; cwd: string }[] = [];
    const weave = makeWeaver(async (brief, cwd) => {
      calls.push({ brief, cwd });
      return '';
    });
    await weave({ tasks, space: '/tmp/space-1', paths: 'src/a.ts\nsrc/b.ts', gaps: ['AC 1 of task:aaa unproven'] });
    expect(calls).toHaveLength(1);
    expect(calls[0].cwd).toBe('/tmp/space-1');
    for (const s of ['task:aaa', 'task:bbb', 'login keeps session', 'src/b.ts', 'AC 1 of task:aaa unproven'])
      expect(calls[0].brief).toContain(s);
  });
  it('first try carries no gap section', async () => {
    let brief = '';
    await makeWeaver(async b => ((brief = b), ''))({ tasks, space: '/s', paths: 'x' });
    expect(brief).not.toMatch(/gap/i);
  });
});

describe('resolution reviewer', () => {
  const review = (out: string) =>
    makeResolutionReviewer(async (_b, cwd) => (cwd === '/tmp/space-2' ? out : ''))({ tasks, space: '/tmp/space-2', plan });

  it('accept line becomes an accepting verdict', async () => {
    expect(await review('chatter\nVERDICT {"accept":true}\n')).toEqual({ accept: true });
  });
  it('gaps, incompatible and ask survive the parse', async () => {
    const v = await review('VERDICT {"accept":false,"gaps":["g1"],"incompatible":"task:aaa","ask":"which?"}');
    expect(v).toEqual({ accept: false, gaps: ['g1'], incompatible: 'task:aaa', ask: 'which?' });
  });
  it('last verdict line wins', async () => {
    expect(await review('VERDICT {"accept":false,"gaps":["old"]}\nVERDICT {"accept":true}')).toEqual({ accept: true });
  });
  it('no verdict is never an accept', async () => {
    const v = await review('ran out of turns');
    expect(v.accept).toBe(false);
    expect(v.gaps?.length).toBeGreaterThan(0);
  });
  it('broken json is never an accept', async () => {
    expect((await review('VERDICT {accept:true')).accept).toBe(false);
  });
  it('brief names the ACs to judge', async () => {
    let brief = '';
    await makeResolutionReviewer(async b => ((brief = b), 'VERDICT {"accept":true}'))({ tasks, space: '/s', plan });
    expect(brief).toContain('logout clears cookie');
    expect(brief).toContain('VERDICT');
  });
});
