/**
 * Puts the pinned SurrealDB server binary at `dist/bin/surreal`, so the tracker spawns a build it
 * ships instead of whatever sits in `~/.surrealdb` or on PATH.
 *
 * `dist/bin` is emptied on every build, then refilled from a cached archive whose SHA-256 must match
 * the pin below. The archive is downloaded once per version into `~/.cache/progress-harness`.
 */
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const VERSION = '4.0.1';
/** Every build SurrealDB publishes for VERSION, keyed by its platform name. Each digest is
 * `download.surrealdb.com/v<VERSION>/surreal-v<VERSION>.<platform>.txt`. */
const SHA256 = {
  'darwin-arm64': '82ef9da958ccccbf13a7d8574208dbeec2ebf4f8732a510246c8d73ef6e3947d',
  'darwin-amd64': '3659503199db7586216742ab1474d0d7202ed5a1e99eff1a7f619580f766397a',
  'linux-arm64': '52b385d8894a61f650679fea21036f0261c4676e3b8e5a84ecb7e4a46baf8f66',
  'linux-amd64': '9d9d26313bf3f1aeffd066def9493932c79053fc9bca8f1b39f83d511f65577d',
  'windows-amd64': '150cf2138b0064dc85825b443e5a87d3bf9338a0e085d01fe09a00466576d595',
};

const os = { darwin: 'darwin', linux: 'linux', win32: 'windows' }[process.platform];
const arch = { arm64: 'arm64', x64: 'amd64' }[process.arch];
const platform = `${os}-${arch}`;
const sha = SHA256[platform];
if (sha === undefined) {
  console.error(
    `fetch-surreal: SurrealDB ${VERSION} has no build for ${process.platform}-${process.arch}`,
  );
  process.exit(1);
}

const windows = os === 'windows';
const name = `surreal-v${VERSION}.${platform}.${windows ? 'exe' : 'tgz'}`;
const exe = windows ? 'surreal.exe' : 'surreal';
const cacheDir = join(homedir(), '.cache', 'progress-harness');
const archive = join(cacheDir, name);
const digest = path => createHash('sha256').update(readFileSync(path)).digest('hex');

if (!existsSync(archive) || digest(archive) !== sha) {
  console.log(`fetch-surreal: downloading ${name}`);
  const res = await fetch(`https://download.surrealdb.com/v${VERSION}/${name}`);
  if (!res.ok) {
    console.error(`fetch-surreal: download failed, HTTP ${res.status}`);
    process.exit(1);
  }
  mkdirSync(cacheDir, { recursive: true });
  writeFileSync(archive, Buffer.from(await res.arrayBuffer()));
  if (digest(archive) !== sha) {
    rmSync(archive);
    console.error(`fetch-surreal: ${name} does not match its pinned SHA-256`);
    process.exit(1);
  }
}

const binDir = join(dirname(fileURLToPath(import.meta.url)), '..', 'dist', 'bin');
rmSync(binDir, { recursive: true, force: true });
mkdirSync(binDir, { recursive: true });
if (windows) copyFileSync(archive, join(binDir, exe));
else execFileSync('tar', ['xzf', archive, '-C', binDir]);
const out = execFileSync(join(binDir, exe), ['version'], { encoding: 'utf8' });
if (!out.startsWith(`${VERSION} `)) {
  console.error(`fetch-surreal: unpacked binary reports "${out.trim()}", expected ${VERSION}`);
  process.exit(1);
}
console.log(`fetch-surreal: dist/bin/${exe} ${VERSION}`);
