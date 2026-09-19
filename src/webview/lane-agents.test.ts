import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { BoardAgent, WorkerRole } from '../shared/protocol.ts';
import { LANE_COPY, laneAgents } from './useBoard.ts';

const agent = (name: string, role: string): BoardAgent => ({
  name,
  // The board's own `role` union is closed; the snapshot comes from a host that can be newer than
  // this bundle, so a role this side does not know is a real arrival and has to be constructible.
  role: role as WorkerRole,
  alive: true,
  briefed: null,
});

const panel = readFileSync(resolve(import.meta.dirname, 'components/RightNowPanel.vue'), 'utf8');

describe('which row a running worker is painted on', () => {
  it('puts the validate worker on a lane row and not in the detached list', () => {
    const validate = agent('guide-validate-worker', 'validate');
    const { byRole, other } = laneAgents([agent('guide-worker', 'task'), validate]);

    expect(byRole.validate).toEqual([validate]);
    expect(other).toEqual([]);
    // The row it lands on has to exist, or the loop over LANE_COPY never paints it.
    expect(LANE_COPY.map(l => l.role)).toContain('validate');
  });

  it('still paints a worker whose role has no lane row of its own', () => {
    const stranger = agent('guide-survey-worker', 'survey');

    const { byRole, other } = laneAgents([stranger]);

    expect(other).toEqual([stranger]);
    expect(Object.values(byRole).flat()).toEqual([]);
  });

  it('paints every worker exactly once — the split is a partition', () => {
    const agents = [
      agent('a', 'task'),
      agent('b', 'triage'),
      agent('c', 'validate'),
      agent('d', 'survey'),
    ];

    const { byRole, other } = laneAgents(agents);

    expect(
      [...Object.values(byRole).flat(), ...other].sort((x, y) => x.name.localeCompare(y.name)),
    ).toEqual(agents);
  });

  it('gives every lane row a list even when nothing is running in it', () => {
    const { byRole } = laneAgents([]);

    for (const lane of LANE_COPY) expect(byRole[lane.role]).toEqual([]);
  });
});

// The component itself is built by the vite webview config and cannot be rendered here, so what the
// panel DOES with this split is proven at the source: both halves must come from `laneAgents`, or
// the tests above prove a function nothing paints with.
describe('RightNowPanel paints from that split', () => {
  it('fills each lane row from the split rather than re-filtering the agents', () => {
    expect(panel).toContain('laneAgents(props.agents)');
    expect(panel).toContain('agents: painted.value.byRole[copy.role]');
    expect(panel).not.toContain('props.agents.filter(a => a.role === copy.role)');
  });

  it('keeps the detached list as the other half of the same split', () => {
    expect(panel).toContain('const otherAgents = computed(() => painted.value.other)');
    expect(panel).toContain('v-for="a in otherAgents"');
  });
});
