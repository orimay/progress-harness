/** opencode (`opencode run`). No per-run tool flags: a run's tool policy is held by its prompt alone. */
import { randomUUID } from 'crypto';
import { existsSync } from 'fs';
import { readFile } from 'fs/promises';
import { homedir } from 'os';
import { join } from 'path';
import type { DiscoveredAccount } from '../../shared/protocol.ts';
import { OpencodeSession } from '../../tracker/mcp-broker.ts';
import { opencodeSkills } from '../agent-extras.ts';
import { probeOpencodeReset } from '../opencode-reset.ts';
import { opencodeSpawnEnv } from '../plugins.ts';
import { discoverOpencodeModels } from './opencode-models.ts';
import type { AgentBackend, StoreQuery } from './types.ts';

/** The id given to the single opencode CLI sign-in. */
export const OPENCODE_ID = 'opencode';

// opencode keeps every session in ONE sqlite database (tables: session, session_message, message,
// part, project, project_directory) rather than a file per run — MEASURED 2026-09-17 by reading
// `.tables` on this file. So the pointer to a transcript is a query, not a path.
const transcriptStore = (q: StoreQuery): string =>
  join(q.home ?? homedir(), '.local', 'share', 'opencode', 'opencode.db');

/**
 * The providers opencode holds credentials for — the KEYS of its `auth.json`, never the values
 * (each value is a live API key). This is as close to an "account" as opencode gets: its auth store
 * has no user identity in it at all.
 */
export async function opencodeProviders(home = homedir()): Promise<string[]> {
  try {
    const auth = JSON.parse(
      await readFile(join(home, '.local', 'share', 'opencode', 'auth.json'), 'utf8'),
    ) as Record<string, unknown>;
    return Object.keys(auth);
  } catch {
    return [];
  }
}

/** opencode reports NO user account: its `auth.json` is `{ <provider>: { type, key } }`. So it gets
 *  exactly ONE row, labelled with the providers it is signed in to, and the row says so in words
 *  rather than inventing a person-shaped account. */
export function opencodeAccount(providers: string[]): DiscoveredAccount {
  return {
    backend: 'opencode',
    id: OPENCODE_ID,
    label: 'opencode CLI sign-in',
    detail: providers.length
      ? `opencode reports no user account, only the providers it is signed in to: ${providers.join(', ')}`
      : 'opencode reports no user account, and it is not signed in to any provider yet',
  };
}

export const opencodeBackend: AgentBackend = {
  id: 'opencode',
  label: 'opencode',
  binName: 'opencode',
  binEnv: 'OPENCODE_BIN',

  command(run, bin) {
    // `--print-logs` IS NOT DEBUG NOISE, IT IS THE ONLY CHANNEL. MEASURED 2026-09-24: `opencode run`
    // against a CAPPED model printed `build · <model>` and NOTHING ELSE, then exited 0 — the cap
    // (`AI_APICallError: Rate limit exceeded`) is written to the log stream, which is off unless
    // this flag is set. So a capped account looked exactly like a worker that did nothing: no hold
    // was ever taken, nothing waited for the reset, and the same account was spawned again on the
    // next dispatch. USER, 2026-09-24: "I know for sure it is out of limits, so it must stop."
    const args = ['run', '--print-logs', '--model', run.model];
    // opencode's name for an effort level is a model `variant` ("provider-specific reasoning
    // effort"), so the same per-stage setting rides that flag there.
    if (run.effort) args.push('--variant', run.effort);
    // `--dir` IS WHERE THE SESSION IS FILED. MEASURED 2026-09-25 with opencode 1.18.30: `run` files
    // its session under the inherited `$PWD`, not the spawn's cwd — the VS Code host's, often `/` —
    // while `session list` lists the project of the real cwd. Without it the resume lookup in
    // `worker-sessions.ts` could not find the session it had just recorded.
    if (run.cwd) args.push('--dir', run.cwd);
    if (run.sessionArgs) args.push(...run.sessionArgs);
    return { cmd: bin, args, env: opencodeSpawnEnv() };
  },

  broker: (_profile, model, bin) => ({
    backend: 'opencode',
    model,
    cmd: bin,
    args: ['serve', '--port', '0'],
    env: opencodeSpawnEnv(),
  }),

  brokerSession: (spec, cwd, log) => new OpencodeSession(spec, cwd, undefined, log),

  transcriptStore,

  // `opencode run` cannot be handed an id to create a session under, but it takes a `--title`: one
  // unique to the run is what finds the session in the store afterwards.
  newSession({ key }) {
    const title = `guide ${key} ${randomUUID()}`;
    return { args: ['--title', title], record: { backend: 'opencode', title } };
  },

  transcriptHints(q) {
    const db = transcriptStore(q);
    if (!existsSync(db)) return [];
    const title = q.recorded?.title;
    return [
      `opencode stores every session in sqlite at ${db}.`,
      title
        ? `Find this run: sqlite3 "${db}" "SELECT id FROM session WHERE title = '${title}'" — harness spawned this worker under that title.`
        : `Find this run: sqlite3 "${db}" "SELECT id, time_created FROM session ORDER BY time_created DESC LIMIT 5" — the newest session working in ${q.cwd} is this worker.`,
      `Read it: sqlite3 "${db}" "SELECT json_extract(m.data,'$.role'), json_extract(p.data,'$.type'), substr(coalesce(json_extract(p.data,'$.text'), json_extract(p.data,'$.state.input.command') || ' => ' || coalesce(json_extract(p.data,'$.state.error'), json_extract(p.data,'$.state.output'))),1,2000) FROM part p JOIN message m ON m.id = p.message_id WHERE p.session_id = '<id>' ORDER BY p.id DESC LIMIT 40"`,
    ];
  },

  // opencode also reads claude's skill folders; its own list names everything it would offer.
  listSkills: bin => opencodeSkills(bin),

  discoverModels: discoverOpencodeModels,

  accounts: async () => [opencodeAccount(await opencodeProviders())],
  legacyAccountId: () => OPENCODE_ID,

  // The CLI prints only `Rate limit exceeded`; the gateway's `retry-after` has the time.
  async capReset(model, bin) {
    const answer = await probeOpencodeReset({ model, bin });
    if (!answer) return undefined;
    return 'why' in answer ? answer : { at: answer.at, label: "when opencode's gateway says it retries" };
  },
};
