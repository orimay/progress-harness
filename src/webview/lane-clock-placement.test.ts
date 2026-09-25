/**
 * THE RUNNING CLOCK HAS ONE FIXED PLACE: the lane's own head line.
 *
 * USER RULING, 2026-09-22: "time that runs … could be on right in the same line as Lane task, Lane
 * triage". It used to be painted on the WORKER row, between the worker's last log line and the
 * task chip — both of them truncating strings — so the one number a reader scans for sat at a
 * different x on every lane and moved as the worker logged. On the head line it is beside the
 * lane's name and phase pill, pushed right, and every lane puts it in the same spot.
 *
 * Asserted on the panel source, like the other clock cases here: what makes this true is a
 * template position plus one `ml-auto` class, which is exactly what a later edit moves back.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const panel = readFileSync(join(__dirname, 'components/RightNowPanel.vue'), 'utf8');

/** The head line: label, phase pill, and now the clock — up to the div that closes it. */
const laneHead = panel.slice(
  panel.indexOf('<div :class="ui.laneHead()">'),
  panel.indexOf('<div :class="ui.does()">'),
);

describe('the lane head carries the running clock', () => {
  it('prints it on the same line as the lane label and phase pill', () => {
    expect(laneHead).toContain('ui.laneElapsed()');
    expect(laneHead).toContain('{{ l.running.text }}');
    expect(laneHead).toContain('ui.laneLabel()');
  });

  it('pins it to the right edge, so it lands in the same place on every lane', () => {
    expect(panel).toMatch(/laneElapsed:\s*'ml-auto/);
  });

  it('still reads the one-second clock, so the number keeps moving', () => {
    expect(panel).toContain('runningFor(live.startedAt, now.value)');
    expect(panel).toContain("import { now } from '../clock'");
  });

  it('says which run it is timing, on hover', () => {
    expect(panel).toContain(':title="l.running.title"');
    expect(panel).toMatch(/has been running that long/);
  });
});

describe('the worker row no longer carries it', () => {
  it('paints no live elapsed span on the worker row', () => {
    expect(panel).not.toContain('runningFor(a.startedAt, now)');
  });

  // USER RULING, 2026-09-25: "Done {{n}}s ago must be located in the same spot as ticking time on
  // task lane … upper right corner". The finished-run counter followed the live one up.
  it('paints no finished-run counter on the worker row', () => {
    expect(panel).not.toContain('endedFor(a, now)');
  });
});

describe('the lane head carries the finished-run counter in the same slot', () => {
  it('prints "done … ago" from the lane head block, with the running clock’s class', () => {
    expect(laneHead).toMatch(
      /v-else-if="l\.done"\s*:class="ui\.laneElapsed\(\)"\s*:title="l\.done\.title"\s*>done \{\{ l\.done\.text \}\} ago</,
    );
  });

  it('reads the newest ended worker on the one-second clock, only while nothing runs', () => {
    expect(panel).toMatch(/const last = live\s*\?\s*undefined/);
    expect(panel).toContain('endedFor(last, now.value)');
    expect(panel).toContain('endedTitle(last)');
  });
});
