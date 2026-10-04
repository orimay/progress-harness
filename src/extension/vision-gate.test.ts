import { describe, expect, it } from 'vitest';
import type { Profile } from '../shared/protocol.ts';
import type { WorkerAssignment } from './harness.ts';
import { blockedAsk, needsEyes, visionGate, type GateAttachment } from './vision-gate.ts';

const blindProfile: Profile = { name: 'opencode', backend: 'opencode', models: ['big-pickle'] };
const sighted: Profile = { name: 'opencode', backend: 'opencode', models: ['kimi-k2.6'] };
const lane: WorkerAssignment = { role: 'task', profile: blindProfile, model: 'big-pickle' };
const standIn: WorkerAssignment = { role: 'task', profile: sighted, model: 'kimi-k2.6' };

const img = (over: Partial<GateAttachment> = {}): GateAttachment => ({
  sid: 'ab12',
  name: 'shot.png',
  mime: 'image/png',
  ...over,
});

const gate = (
  attachments: GateAttachment[],
  opts: { sees?: boolean; stand?: WorkerAssignment } = {},
) =>
  visionGate({
    assignment: lane,
    attachments,
    capable: (_p, model) => (opts.sees ?? false) || model === 'kimi-k2.6',
    standIn: () => opts.stand,
  });

describe('needsEyes', () => {
  it('is only about images nobody has looked at yet', () => {
    expect(needsEyes(img())).toBe(true);
    expect(needsEyes(img({ description: 'a login screen' }))).toBe(false);
    expect(needsEyes(img({ mime: 'text/plain' }))).toBe(false);
  });

  it('counts a blank description as no description', () => {
    expect(needsEyes(img({ description: '   ' }))).toBe(true);
  });
});

describe('visionGate', () => {
  it('says nothing when there is nothing to look at', () => {
    expect(gate([])).toEqual({ kind: 'clear' });
  });

  // The describe-once rule holding: one look is the whole cost, whoever paid it.
  it('says nothing when the file has already been described', () => {
    expect(gate([img({ description: 'the settings tab, Save disabled' })])).toEqual({
      kind: 'clear',
    });
  });

  it('says nothing when the lane can see the file itself', () => {
    expect(gate([img()], { sees: true })).toEqual({ kind: 'clear' });
  });

  // USER RULING, 2026-09-22: fall back "for just this piece of work" — the stand-in describes and
  // the task goes back to the model it was bound to.
  it('sends the unseen files to the first capable hop', () => {
    expect(gate([img(), img({ sid: 'cd34', description: 'seen' })], { stand: standIn })).toEqual({
      kind: 'side-run',
      assignment: standIn,
      attachments: [img()],
    });
  });

  // Token audit 9ptvq77m: triage that Reads an image itself carries it for the rest of its run.
  it('sends a sighted lane to a side-run when told to always describe', () => {
    const out = visionGate({
      assignment: lane,
      attachments: [img()],
      capable: () => true,
      standIn: () => standIn,
      alwaysDescribe: true,
    });
    expect(out).toEqual({ kind: 'side-run', assignment: standIn, attachments: [img()] });
  });

  it('lets a sighted lane look itself when always-describe has no hop left', () => {
    const out = visionGate({
      assignment: lane,
      attachments: [img()],
      capable: () => true,
      standIn: () => undefined,
      alwaysDescribe: true,
    });
    expect(out).toEqual({ kind: 'clear' });
  });

  it('blocks the task when no hop can see, with the question to park', () => {
    const out = gate([img()]);
    expect(out.kind).toBe('blocked');
    if (out.kind !== 'blocked') return;
    expect(out.ask).toContain('shot.png');
    expect(out.attachments).toEqual([img()]);
  });
});

describe('blockedAsk', () => {
  it('asks for a transcription, the same thing a describer would have written', () => {
    const ask = blockedAsk([img()]);
    expect(ask).toContain('Transcribe any text in it exactly');
    expect(ask).toContain('instead of the');
  });

  it('names every file, and reads for more than one', () => {
    const ask = blockedAsk([img(), img({ sid: 'cd34', name: 'two.png' })]);
    expect(ask).toContain('shot.png, two.png');
    expect(ask).toContain('these files');
  });
});
