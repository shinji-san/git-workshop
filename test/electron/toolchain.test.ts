import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { bundledToolchain } from '../../src/electron/main/toolchain';

describe('bundledToolchain', () => {
  let root: string;

  const touch = (rel: string) => {
    const file = path.join(root, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, '');
  };

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'gw-toolchain-test-'));
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  it.each(['ucrt64', 'mingw64'])('finds git in the %s layout', (prefix) => {
    touch('usr/bin/bash.exe');
    touch(`${prefix}/bin/git.exe`);
    const gitDir = path.join(root, prefix, 'bin');
    expect(bundledToolchain(root)).toEqual({
      toolchainBin: [path.join(root, 'usr', 'bin'), gitDir, path.join(root, 'cmd')].join(path.delimiter),
      gitBin: path.join(gitDir, 'git.exe'),
      shellPath: path.join(root, 'usr', 'bin', 'bash.exe'),
    });
  });

  it('ignores a prefix without git.exe', () => {
    touch('usr/bin/bash.exe');
    touch('mingw64/bin/other.exe');
    touch('ucrt64/bin/git.exe');
    expect(bundledToolchain(root)?.gitBin).toBe(path.join(root, 'ucrt64', 'bin', 'git.exe'));
  });

  it('returns undefined when bash or git is missing', () => {
    expect(bundledToolchain(root)).toBeUndefined();
    touch('usr/bin/bash.exe');
    expect(bundledToolchain(root)).toBeUndefined();
  });
});
