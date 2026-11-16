import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { runCheck } from './gate.ts';

// From the gate entry point: suspect runs reach the judge, "working" backs off, the user overrules.
const KEYS = ['GUIDE_STUCK_MS', 'GUIDE_STUCK_JUDGE', 'GUIDE_STUCK_BACKOFF_MS', 'GUIDE_STUCK_CONTROL_DIR'];
const held: Record<string, string | undefined> = {};
const helpers: ChildProcess[] = [];
let asks = '';
let ctl = '';

beforeEach(() => {
  for (const k of KEYS) held[k] = process.env[k];
  const box = mkdtempSync(join(tmpdir(), 'stuck-judge-'));
  asks = join(box, 'asks');
  ctl = mkdtempSync(join(tmpdir(), 'stuck-ctl-'));
  process.env.GUIDE_STUCK_MS = '800';
  process.env.GUIDE_STUCK_BACKOFF_MS = '1500';
  process.env.GUIDE_STUCK_CONTROL_DIR = ctl;
  process.env.GUIDE_STUCK_JUDGE = '';
});
afterEach(() => {
  for (const k of KEYS) {
    if (held[k] === undefined) delete process.env[k];
    else process.env[k] = held[k];
  }
  for (const h of helpers.splice(0)) h.kill('SIGKILL');
});

const judge = (says: string) => {
  process.env.GUIDE_STUCK_JUDGE = `node -e "require('fs').appendFileSync('${asks}', Date.now()+'\\n');console.log('${says}')"`;
};
const askTimes = () => (existsSync(asks) ? readFileSync(asks, 'utf8').trim().split('\n').map(Number) : []);
const dir = () => mkdtempSync(join(tmpdir(), 'stuck-run-'));
/** Spins 2 threads (one may starve below the busy share on a loaded machine) for `ms`, then exits 0; `ms` 0 = forever. */
const spin = (ms: number, body = '') =>
  `node -e "const{Worker}=require('worker_threads');const ws=[];for(let i=0;i<1;i++)ws.push(new Worker('for(;;){}',{eval:true}));const end=Date.now()+${ms || 1e12};let n=0;while(Date.now()<end){${body}}process.exit(0)"`;

/** Stand-in for the board: writes `say` into the control file of the first run that appears. */
function user(say: string) {
  const h = spawn(
    process.execPath,
    ['-e', `const fs=require('fs'),p=require('path'),d=${JSON.stringify(ctl)};const t=setInterval(()=>{const f=fs.readdirSync(d).find(x=>x.endsWith('.run'));if(f){fs.writeFileSync(p.join(d,f.slice(0,-4)),${JSON.stringify(say)});clearInterval(t)}},50)`],
    { stdio: 'ignore' },
  );
  helpers.push(h);
}

describe('stuck judge through runCheck', () => {
  it('an empty busy loop is judged stuck and stopped', () => {
    judge('stuck');
    const r = runCheck(spin(0), dir());
    expect(r.exitCode).toBe(124);
    expect(r.timedOut).toBe(true);
    expect(r.output).toMatch(/judged stuck/);
    expect(askTimes().length).toBe(1);
  }, 120_000);

  it('a busy run that keeps writing files is never sent to the judge and finishes', () => {
    judge('stuck');
    const r = runCheck(spin(5000, "if(Date.now()%150===0)require('fs').writeFileSync('f'+(n++%5),String(n));"), dir());
    expect(r.exitCode).toBe(0);
    expect(askTimes()).toEqual([]);
  }, 120_000);

  it('a judge answering working keeps a suspect run alive, and each next ask comes later', () => {
    judge('working');
    // Ends on the third ask, not on a wall-clock span: a starved spinner just takes longer.
    const third = `if(Date.now()>=n){n=Date.now()+100;try{if(require('fs').readFileSync('${asks}','utf8').trim().split('\\\\n').length>=3)process.exit(0)}catch{}}`;
    const r = runCheck(spin(0, third), dir());
    expect(r.exitCode).toBe(0);
    const t = askTimes();
    expect(t.length).toBe(3);
    expect(t[1] - t[0]).toBeGreaterThanOrEqual(1500);
    expect(t[2] - t[1]).toBeGreaterThanOrEqual(3000);
  }, 120_000);

  it('a user overrule keeps a run alive though the judge says stuck', () => {
    judge('stuck');
    user('overrule');
    const r = runCheck(spin(5000), dir());
    expect(r.exitCode).toBe(0);
    expect(r.timedOut).toBe(false);
  }, 120_000);

  it('a user stop ends the run', () => {
    judge('working');
    user('stop');
    const r = runCheck(spin(0), dir());
    expect(r.exitCode).toBe(124);
    expect(r.output).toMatch(/stopped by the user/);
  }, 120_000);
});
