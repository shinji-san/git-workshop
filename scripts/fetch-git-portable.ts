/**
 * Provisions the Windows toolchain for `dist:win`: downloads Git for Windows *Portable*
 * (PortableGit – the full MSYS2 userland with bash, coreutils and vim, NOT MinGit) and
 * extracts it into `vendor/git-portable/`, where electron-builder picks it up as
 * extraResources (-> `resources/toolchain/` at runtime, see resolveToolchain() in main.ts).
 *
 * Idempotent: skips if already extracted, whatever the version. After bumping the pin below run it
 * once with FORCE=1, which replaces the old content. Extraction needs 7-Zip (Linux/macOS: install
 * p7zip; Windows: 7z on PATH) because the asset is a 7-Zip SFX.
 *
 * Overridable via env: GIT_FOR_WINDOWS_VERSION, GIT_FOR_WINDOWS_TAG, GIT_FOR_WINDOWS_URL,
 * GIT_FOR_WINDOWS_SHA256. The pinned version is always verified against the pinned hash; for any
 * other version set GIT_FOR_WINDOWS_SHA256 (the script prints the hash when there is none).
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { bundledToolchain } from '../src/electron/main/toolchain';

/** The release we ship. Bump both together; the hash is listed in the GitHub release notes. */
const PINNED_VERSION = '2.56.1.2';
const PINNED_SHA256 = '61c3b2828a05e801c8b0f70abfd6df3d8af8c25dfd117d96aadb28f6f326f391';

const VERSION = process.env.GIT_FOR_WINDOWS_VERSION ?? PINNED_VERSION;
const TAG = process.env.GIT_FOR_WINDOWS_TAG ?? releaseTag(VERSION);
const ASSET = `PortableGit-${VERSION}-64-bit.7z.exe`;
const URL =
  process.env.GIT_FOR_WINDOWS_URL ??
  `https://github.com/git-for-windows/git/releases/download/${TAG}/${ASSET}`;
const SHA256 =
  process.env.GIT_FOR_WINDOWS_SHA256?.trim() || (VERSION === PINNED_VERSION ? PINNED_SHA256 : undefined);

const TARGET = path.resolve('vendor/git-portable');

async function main(): Promise<void> {
  const present = bundledToolchain(TARGET);
  if (present && process.env.FORCE !== '1') {
    console.log(`[git-portable] already present (${present.gitBin}); skipping. Set FORCE=1 to re-fetch.`);
    return;
  }

  const sevenZip = findSevenZip();
  if (!sevenZip) {
    fail(
      '7-Zip not found. Install it (Linux: `apt-get install p7zip-full`, macOS: `brew install p7zip`, ' +
        'Windows: install 7-Zip and add 7z to PATH) or place PortableGit manually in vendor/git-portable/.',
    );
  }

  fs.mkdirSync(TARGET, { recursive: true });
  const tmp = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'git-portable-')), ASSET);

  console.log(`[git-portable] downloading ${URL}`);
  await download(URL, tmp);

  const digest = sha256OfFile(tmp);
  if (SHA256) {
    if (digest.toLowerCase() !== SHA256.toLowerCase()) {
      fail(`sha256 mismatch! expected ${SHA256}, got ${digest}`);
    }
    console.log('[git-portable] sha256 verified.');
  } else {
    console.log(`[git-portable] sha256 = ${digest} (set GIT_FOR_WINDOWS_SHA256 to verify future runs)`);
  }

  // Drop the previous toolchain first: extracting over it would leave stale binaries behind.
  for (const entry of fs.readdirSync(TARGET)) {
    if (entry !== 'README.md') fs.rmSync(path.join(TARGET, entry), { recursive: true, force: true });
  }

  console.log(`[git-portable] extracting into ${TARGET}`);
  const res = spawnSync(sevenZip, ['x', '-y', `-o${TARGET}`, tmp], { stdio: 'inherit' });
  fs.rmSync(path.dirname(tmp), { recursive: true, force: true });
  if (res.status !== 0) fail('extraction failed.');
  if (!bundledToolchain(TARGET)) {
    fail(`no usable bash.exe + git.exe under ${TARGET} – not PortableGit (but MinGit?), or its layout changed (see toolchain.ts).`);
  }

  console.log('[git-portable] ready.');
}

/** Maps an asset version to its git tag: 2.56.1.2 -> v2.56.1.windows.2, 2.47.1 -> v2.47.1.windows.1. */
function releaseTag(version: string): string {
  const [major, minor, patch, revision = '1'] = version.split('.');
  return `v${major}.${minor}.${patch}.windows.${revision}`;
}

/** Stream the (large, redirecting) download straight to disk. */
async function download(url: string, dest: string): Promise<void> {
  const res = await fetch(url, { redirect: 'follow' });
  if (!res.ok || !res.body) fail(`download failed: HTTP ${res.status} ${res.statusText}`);
  await pipeline(Readable.fromWeb(res.body as Parameters<typeof Readable.fromWeb>[0]), fs.createWriteStream(dest));
}

function findSevenZip(): string | undefined {
  for (const bin of ['7z', '7za', '7zz']) {
    if (!spawnSync(bin, [], { stdio: 'ignore' }).error) return bin;
  }
  return undefined;
}

function sha256OfFile(file: string): string {
  return createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

function fail(message: string): never {
  console.error(`[git-portable] ${message}`);
  process.exit(1);
}

main().catch((err) => fail(String(err)));