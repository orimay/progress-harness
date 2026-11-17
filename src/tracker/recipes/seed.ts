/**
 * SEED RECIPES — today's check behaviour, written as data.
 *
 * This file is the only place in the check code that names a tool, a library or a command. The
 * code in `../checkspace.ts` knows only the operation names and their contracts below; the
 * commands come from here. A later step stores recipes in the database and lets the harness learn
 * and revise them; until then this seed is the one recipe set, and it reproduces the behaviour the
 * code used to hard-code, verdict for verdict.
 */

/** A word-match on a command or its output, and the words to explain it with. */
export interface Marker {
  /** RegExp source. */
  re: string;
  /** RegExp flags. */
  flags?: string;
  why: string;
}

/** A folder a framework generates in place, and the command that generates it. */
export interface Generated {
  /** Folder name, matched anywhere in the tree. */
  folder: string;
  /** argv, run in the folder's parent inside the copy. */
  cmd: string[];
  /** Folder, relative to each ancestor package, put first on PATH for `cmd`. */
  binDir: string;
}

export interface Recipes {
  /** Command shapes that reach outside the tree, so must run in the real tree. */
  realTree: Marker[];
  /** Failure output that means the copy was the wrong place, not the code. */
  misfire: Marker[];
  /** argv printing the tree's files, one path per line. Empty or failing = no file list. */
  fileList: string[];
  /**
   * The copy's sync. argv prefix; the code appends the file-list or exclude arguments, then
   * `<root>/` and `<copy>/`. It must delete from the copy what left the tree.
   */
  sync: { cmd: string[]; fileListFlag: string; exclude: string };
  /** Names never copied and never walked when there is no file list. */
  neverCopied: string[];
  /** Folder names linked into the copy from the tree, never copied. */
  linked: string[];
  /** Names marking a nested repository: what lies under one belongs to it, and is linked whole. */
  repoMarkers: string[];
  /** Empty folders made at the copy's top, so file walkers treat it as a tree of its own. */
  boundary: string[];
  generated: Generated[];
  /** Command basenames that ARE a test runner. */
  testRunners: string[];
  /** Command basenames that are a test runner only in front of `test`. */
  testSubcommandRunners: string[];
  /** Command basenames that make a check heavy (tracker/heavy-slot.ts), beside the test runners. */
  heavyTools: string[];
  /** Package managers whose `heavySubcommands` make a check heavy. */
  packageManagers: string[];
  heavySubcommands: string[];
  /** CLI names whose backticked use in a note is a command the reader can re-run. */
  cliTools: string[];
  /** Project-root marker files, by tier: the first tier that finds one walking up wins. */
  rootMarkers: string[][];
  /** Command that builds this folder AND installs the result where the user runs it. Validators never run it. */
  installBuild: string;
  /** Home-relative bin folders searched for an executable after PATH. */
  homeBinDirs: string[];
  /** Version-control reads. An empty argv means no VCS here: what is built on it reports itself unrun. */
  vcs: Vcs;
}

export interface Vcs {
  /** CLI name, for commands a worker re-runs (`<name> show <c>^:<path>`) and read-only research. */
  name: string;
  /** Read-only subcommands research may run. */
  reads: string[];
  /** argv printing changed files under cwd, one status line each: 2-char status, space, path. */
  dirtyFiles: string[];
  /** argvs whose output lines are paths under cwd, relative to it, not yet committed. */
  uncommitted: string[][];
  /** argv printing files named by commits since `{since}` (unix seconds), one per line. */
  changedSince: string[];
  /** argv printing one file as it was before commit `{rev}`; `{path}` is root-relative. Exits non-zero when absent there. */
  parentFile: string[];
  /** argv printing commit `{rev}`'s commit time in unix seconds. Empty → fix age is not checked. */
  commitTime?: string[];
  /** Environment added to every call: no prompts, no locks. */
  env: Record<string, string>;
}

/** Tool names harness code, prompts and tests must never carry; the audit test greps src/ for them. */
/** Tools only the author's machine has: no shipped file names them (shared/portability.test.ts). */
export const LOCAL_ONLY_TOOLS = ['jj'];

export const KNOWN_TOOLS = [
  'git',
  ...LOCAL_ONLY_TOOLS,
  'svn',
  'rsync',
  'nuxt',
  'orbstack',
  'virtualbox',
  'storybook',
  'vitest',
  'jest',
  'playwright',
];

export const SEED: Recipes = {
  realTree: [
    { re: String.raw`\bdocker\b|\bdocker-compose\b|\bpodman\b`, why: 'it drives containers' },
    { re: String.raw`\bcompose\s+(up|run|exec|build)\b`, why: 'it drives containers' },
    { re: String.raw`\bkubectl\b|\bminikube\b`, why: 'it drives cluster' },
    { re: String.raw`\b(psql|mysql|redis-cli|mongosh)\b`, why: 'it talks to database' },
    { re: String.raw`\bplaywright\b|\bcypress\b|\bselenium\b`, why: 'it drives browser' },
    { re: String.raw`(?:localhost|127\.0\.0\.1|0\.0\.0\.0):\d+`, why: 'it binds port' },
    { re: String.raw`--port[= ]\d+|\bPORT=\d+`, why: 'it binds port' },
    {
      re: String.raw`\bvp (?:dev|serve|preview)\b|\bnpm run (?:dev|start|serve)\b`,
      why: 'it starts server',
    },
  ],
  misfire: [
    { re: 'EADDRINUSE|address already in use', flags: 'i', why: 'port it wants is already taken' },
    {
      re: 'cannot connect to the docker daemon|docker: command not found',
      flags: 'i',
      why: 'it needs docker',
    },
    { re: 'ECONNREFUSED', why: 'it expects service that is not running beside it' },
    {
      re: 'no such container|network .* not found',
      flags: 'i',
      why: 'it expects containers that live elsewhere',
    },
  ],
  fileList: ['git', 'ls-files', '--cached', '--others', '--exclude-standard'],
  sync: { cmd: ['rsync', '-a', '--delete'], fileListFlag: '--files-from=', exclude: '--exclude' },
  neverCopied: [
    '.git',
    '.jj',
    '.hg',
    '.svn',
    '.guide',
    'node_modules',
    'dist',
    'build',
    'target',
    '.venv',
    '.next',
    '.cache',
    'coverage',
    '.nuxt',
  ],
  linked: ['node_modules'],
  repoMarkers: ['.git'],
  boundary: ['.git'],
  generated: [{ folder: '.nuxt', cmd: ['nuxt', 'prepare'], binDir: 'node_modules/.bin' }],
  testRunners: ['vitest'],
  testSubcommandRunners: ['bun', 'vp'],
  heavyTools: ['tsc', 'vue-tsc', 'playwright', 'jest'],
  packageManagers: ['npm', 'pnpm', 'yarn', 'bun', 'vp', 'vpx', 'vpr'],
  heavySubcommands: ['test', 'run', 'build', 'exec', 'x'],
  cliTools: [
    'npm',
    'pnpm',
    'yarn',
    'npx',
    'bun',
    'vp',
    'vpx',
    'vpr',
    'tsc',
    'git',
    'grep',
    'node',
    'python3?',
    'curl',
  ],
  rootMarkers: [['pnpm-workspace.yaml'], ['.git']],
  installBuild: 'npm run build',
  homeBinDirs: [
    '.opencode/bin',
    '.local/bin',
    '.bun/bin',
    '.npm-global/bin',
    'bin',
    '.opencode/node_modules/.bin',
  ],
  vcs: {
    name: 'git',
    reads: ['log', 'show', 'diff'],
    dirtyFiles: ['git', 'status', '--porcelain', '--untracked-files=all', '--', '.'],
    uncommitted: [
      ['git', 'diff', '--name-only', '--relative', 'HEAD'],
      ['git', 'ls-files', '--others', '--exclude-standard'],
    ],
    changedSince: ['git', 'log', '--since=@{since}', '--name-only', '--format='],
    parentFile: ['git', 'show', '{rev}^:{path}'],
    commitTime: ['git', 'show', '-s', '--format=%ct', '{rev}'],
    env: { GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0' },
  },
};
