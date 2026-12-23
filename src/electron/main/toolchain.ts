import * as fs from 'node:fs';
import * as path from 'node:path';

export interface BundledToolchain {
  /** PATH prefix: bash/coreutils/vim, git, and the cmd wrappers. */
  readonly toolchainBin: string;
  readonly gitBin: string;
  readonly shellPath: string;
}

/** MSYS2 prefixes that may hold git.exe: Git for Windows moved from mingw64 to ucrt64. */
const GIT_PREFIXES = ['ucrt64', 'mingw64'];

/**
 * Locates bash and git inside an extracted Git for Windows Portable. Returns undefined when either
 * is missing. Used by the app at runtime and by scripts/fetch-git-portable.ts, so a layout the app
 * cannot use already fails the Windows build.
 */
export function bundledToolchain(root: string): BundledToolchain | undefined {
  const usrBin = path.join(root, 'usr', 'bin');
  const shellPath = path.join(usrBin, 'bash.exe');
  const gitDir = GIT_PREFIXES.map((prefix) => path.join(root, prefix, 'bin')).find((dir) =>
    fs.existsSync(path.join(dir, 'git.exe')),
  );
  if (!gitDir || !fs.existsSync(shellPath)) return undefined;
  return {
    toolchainBin: [usrBin, gitDir, path.join(root, 'cmd')].join(path.delimiter),
    gitBin: path.join(gitDir, 'git.exe'),
    shellPath,
  };
}
