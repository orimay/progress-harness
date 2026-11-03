/**
 * Body of the `guide` shim on a worker's PATH. Measured 2026-11-03: the endpoint-security agent
 * SIGKILLs `node <script> <arg>` (exit 137, no output) once one argument reaches 986 characters,
 * so every long `step` payload died before the CLI could say why. `node -e` is not killed; the
 * splice puts the bundle path back where the CLI expects `process.argv[1]`.
 */
export const GUIDE_SHIM = [
  '#!/bin/sh',
  `exec "$GUIDE_NODE_BIN" -e 'process.argv.splice(1, 0, process.env.GUIDE_CLI_BIN); require(process.env.GUIDE_CLI_BIN)' -- "$@"`,
].join('\n');
