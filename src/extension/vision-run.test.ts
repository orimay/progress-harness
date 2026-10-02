import { describe, expect, it } from 'vitest';
import { visionDoneLine, visionRunLine, visionRunPrompt, type VisionRunInput } from './vision-run.ts';

/**
 * The prompt IS the feature: the lane that reads the description cannot go back and look at the
 * file, so a half that quietly falls out of the template costs a task, not a paragraph. Asserted
 * on the filled shape for that reason — every placeholder consumed, every part present.
 */
const input = (over: Partial<VisionRunInput> = {}): VisionRunInput => ({
  context: {
    title: 'Board shows the wrong unread count',
    acceptanceCriteria: ['The count matches the tracker', 'It clears on read'],
    originating: 'look at this, the badge says 4\nbut there are two',
  },
  attachments: [{ sid: 'ab12', name: 'screenshot.png', mime: 'image/png' }],
  cli: 'guide',
  onBehalfOf: 'opencode/big-pickle',
  ...over,
});

describe('visionRunPrompt', () => {
  // `<path>` and `<everything you got from it>` stay — they are the command's own arguments, the
  // same ones `attachmentListing` prints. Nothing the template was supposed to fill may survive.
  it('leaves no template slot unfilled', () => {
    const p = visionRunPrompt(input());
    expect(p).not.toMatch(/\{\{|\$\{|undefined/);
    expect(p).not.toContain('<title>');
    expect(p).not.toContain('<model>');
  });

  it('says WHY first — the description replaces the file for everyone after', () => {
    const p = visionRunPrompt(input());
    expect(p).toContain('REPLACES the file');
    expect(p.indexOf('REPLACES the file')).toBeLessThan(p.indexOf('HOW TO DESCRIBE'));
  });

  it('names the model it is looking for, so the describer knows who is blind', () => {
    expect(visionRunPrompt(input())).toContain('opencode/big-pickle');
  });

  it('carries the task, its criteria and the originating text verbatim', () => {
    const p = visionRunPrompt(input());
    expect(p).toContain('Board shows the wrong unread count');
    expect(p).toContain('1. The count matches the tracker');
    expect(p).toContain('2. It clears on read');
    expect(p).toContain('> look at this, the badge says 4');
    expect(p).toContain('> but there are two');
  });

  it('holds a freshly triaged task with no criteria and no message', () => {
    const p = visionRunPrompt(
      input({ context: { title: 'Fix the header' } }),
    );
    expect(p).toContain('Acceptance criteria: none recorded yet.');
    expect(p).not.toContain('arrived with this');
  });

  it('gives the open and describe command for every file, by short id', () => {
    const p = visionRunPrompt(
      input({
        attachments: [
          { sid: 'ab12', name: 'a.png', mime: 'image/png' },
          { sid: 'cd34', name: 'b.png', mime: 'image/png' },
        ],
      }),
    );
    expect(p).toContain('guide attachment open ab12 --out');
    expect(p).toContain('guide attachment describe ab12');
    expect(p).toContain('guide attachment open cd34 --out');
    expect(p).toContain('guide attachment describe cd34');
  });

  it('uses the caller CLI invocation, so a dev tree gets its own entry point', () => {
    const p = visionRunPrompt(input({ cli: 'node /opt/guide/cli.js' }));
    expect(p).toContain('node /opt/guide/cli.js attachment open ab12');
  });

  it('asks for transcription, not summary, and forbids guessing at what is unreadable', () => {
    const p = visionRunPrompt(input());
    expect(p).toContain('VERBATIM');
    expect(p).toMatch(/Never guess at it/);
  });

  it('forbids advice — the description is evidence, the reader decides', () => {
    expect(visionRunPrompt(input())).toContain('No advice, no proposed fix');
  });

  it('tells it to hand back rather than carry on with the task', () => {
    const p = visionRunPrompt(input());
    expect(p).toContain('no edits, no task updates');
  });
});

describe('visionRunLine', () => {
  // USER RULING, 2026-09-21: no silent fallback. A run the user did not ask for says so.
  it('names who looked, for whom, and how much', () => {
    expect(
      visionRunLine({
        profile: 'opencode',
        model: 'kimi-k2.6',
        onBehalfOf: 'opencode/big-pickle',
        count: 2,
      }),
    ).toBe(
      'opencode · kimi-k2.6 is reading 2 files for opencode/big-pickle, which reports no image input',
    );
  });

  it('counts one file as one file', () => {
    expect(
      visionRunLine({ profile: 'p', model: 'm', onBehalfOf: 'b', count: 1 }),
    ).toContain('1 file for');
  });
});

describe('visionDoneLine', () => {
  // The side-run line alone leaves the board looking stalled while the lane respawns.
  it('says the look landed and where the lane resumes', () => {
    expect(
      visionDoneLine({
        profile: 'OC',
        model: 'opencode/muse-spark-1.3-contributor-free',
        onBehalfOf: 'OC (opencode/big-pickle)',
        count: 1,
        lane: 'triage',
      }),
    ).toBe(
      'OC · opencode/muse-spark-1.3-contributor-free described 1 file — triage resumes on OC (opencode/big-pickle)',
    );
  });

  it('counts several files and names the lane that resumes', () => {
    expect(
      visionDoneLine({ profile: 'p', model: 'm', onBehalfOf: 'b', count: 3, lane: 'task' }),
    ).toBe('p · m described 3 files — task resumes on b');
  });
});
