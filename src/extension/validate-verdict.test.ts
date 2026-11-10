// oxlint-disable typescript/require-await -- async port doubles, see validate-supervisor.test.ts
import { describe, expect, it } from 'vitest';
import { createValidateSupervisor, ValidateSpawn } from './validate-supervisor.ts';
import { describeVerdict } from './validate-verdict.ts';

async function settle(): Promise<void> {
  for (let i = 0; i < 8; i++) await new Promise(r => setTimeout(r, 0));
}

describe('the validate lane log says what each validator decided', () => {
  it('an approval names every criterion re-checked and what came back', () => {
    const line = describeVerdict({
      state: 'done',
      validated_acs: [
        { ac: 1, checked: 'npx faketest run a.test.ts', result: '3 passed' },
        { ac: 2, checked: 'read src/a.ts:10-20', result: 'footer present' },
      ],
    });
    expect(line).toContain('approved');
    expect(line).toContain('AC1');
    expect(line).toContain('npx faketest run a.test.ts');
    expect(line).toContain('3 passed');
    expect(line).toContain('AC2');
  });

  it('an approval leads with the request it was judged against', () => {
    const line = describeVerdict({
      state: 'done',
      verdict_request: 'user asked for held questions → saw lanes hold three',
      ac_checks: [{ ac: 1, checked: 'x', result: 'y' }],
    });
    expect(line.indexOf('user asked for held questions')).toBeLessThan(line.indexOf('AC1'));
  });

  it('a send-back names each unmet criterion and its gap', () => {
    const line = describeVerdict({ state: 'open', ac_gaps: [{ ac: 2, gap: 'no test for empty input' }] });
    expect(line).toContain('sent back');
    expect(line).toContain('AC2');
    expect(line).toContain('no test for empty input');
  });

  it('a task still validating says no verdict was filed', () => {
    expect(describeVerdict({ state: 'validating' })).toContain('no verdict');
  });

  it('a deleted task says so', () => {
    expect(describeVerdict(null)).toContain('gone');
  });

  it('a very long check is cut so one line stays readable', () => {
    const line = describeVerdict({ state: 'done', validated_acs: [{ ac: 1, checked: 'x'.repeat(5000), result: 'ok' }] });
    expect(line.length).toBeLessThan(1200);
  });

  it('the lane reports the verdict after a validator ran, under the task id', async () => {
    const details: string[] = [];
    const sup = createValidateSupervisor({
      spawn: async (_id, started) => {
        started?.();
        return ValidateSpawn.worked;
      },
      verdict: async id => `approved ${id}-marker`,
      onState: (_s, d) => details.push(d),
    });
    sup.start();
    sup.enqueue('task:v');
    await settle();
    expect(details.some(d => d.includes('task:v') && d.includes('approved task:v-marker'))).toBe(true);
    await sup.stop();
  });

  it('no verdict line when no validator was launched', async () => {
    const details: string[] = [];
    const sup = createValidateSupervisor({
      spawn: async () => ValidateSpawn.unneeded,
      verdict: async () => 'approved SHOULD-NOT-APPEAR',
      onState: (_s, d) => details.push(d),
    });
    sup.start();
    sup.enqueue('task:n');
    await settle();
    expect(details.some(d => d.includes('SHOULD-NOT-APPEAR'))).toBe(false);
    await sup.stop();
  });
});

describe('a verdict with no per-criterion checks is not an approval', () => {
  it('done with no checks reads as a rejection', () => {
    const line = describeVerdict({ state: 'done' });
    expect(line).not.toContain('approved');
    expect(line).toContain('rejected');
  });

  it('done with checks only on ac_checks still names them', () => {
    const line = describeVerdict({ state: 'done', ac_checks: [{ ac: 1, checked: 'npm test', result: '40 passed' }] });
    expect(line).toContain('approved');
    expect(line).toContain('40 passed');
  });
});
