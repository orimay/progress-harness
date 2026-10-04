import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { RecordId } from 'surrealdb';
import { describe, expect, it } from 'vitest';
import type { Profile } from '../shared/protocol.ts';
import { attachmentListing } from '../tracker/db/attachments.ts';
import type { AttachmentRecord } from '../tracker/db/schema.ts';
import type { WorkerAssignment } from './harness.ts';
import { visionGate } from './vision-gate.ts';

/**
 * TRIAGE NEVER OPENS AN UNDESCRIBED IMAGE ITSELF. Token audit 9ptvq77m (msg c3xp4jj7): a sighted
 * triage lane got `clear`, Read the PNG, and carried it every later turn. Source-reading for the
 * wiring because `index.ts` imports `vscode`.
 */
const index = readFileSync(join(import.meta.dirname, 'index.ts'), 'utf8');

const claude: Profile = { name: 'claude', backend: 'claude', models: ['opus'] };
const triageLane: WorkerAssignment = { role: 'triage', profile: claude, model: 'opus' };
const describer: WorkerAssignment = { role: 'triage', profile: claude, model: 'haiku' };

const row = (description?: string): AttachmentRecord =>
  ({
    id: new RecordId('attachment', 'att1'),
    name: 'att1.png',
    mime: 'image/png',
    data: '',
    size: 10,
    description,
  }) as AttachmentRecord;

describe('triage of a message with an undescribed image, on a sighted lane', () => {
  it('describedForTriage asks the walk to always describe', () => {
    const fn = /async function describedForTriage\([\s\S]*?\n}\n/.exec(index)?.[0] ?? '';
    expect(fn).toContain('alwaysDescribe: true');
  });

  it('the walk hands that to the gate, which picks a side-run over the sighted lane', () => {
    expect(index).toContain('visionGateFor(assignment, current, subject.alwaysDescribe)');
    const gate = visionGate({
      assignment: triageLane,
      attachments: [{ sid: 'att1', name: 'att1.png', mime: 'image/png' }],
      capable: () => true,
      standIn: () => describer,
      alwaysDescribe: true,
    });
    expect(gate.kind).toBe('side-run');
  });

  it('a side-run gate is what the walk spends on runVisionSideRun', () => {
    const walk = /async function walkForDescriptions\([\s\S]*?\n}\n/.exec(index)?.[0] ?? '';
    expect(walk).toMatch(/if \(gate\.kind !== 'side-run'\) return gate;[\s\S]*runVisionSideRun\(/);
  });

  it('once described, the triage brief carries only the description', () => {
    const brief = attachmentListing([row('Error dialog: "ENOENT /tmp/x"')], { triage: true });
    expect(brief).toContain('Error dialog: "ENOENT /tmp/x"');
    expect(brief).not.toContain('not described yet — open it');
    expect(brief).toContain('do NOT open or Read file');
  });
});
