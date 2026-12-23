/**
 * Starts a PACKAGED app and works through one exercise, to prove that the installer content runs on
 * this OS: PTY + bash, the bundled git (Windows), validation, progress, graph. Unit tests and the
 * build cannot see a broken toolchain path or native module; this can.
 *
 * Run: npm run smoke:packaged -- <executable> [--shots <dir>] [-- <extra Electron args>]
 *
 * Drives the renderer over the Chrome DevTools Protocol (no extra dependency). HOME and the temp dir
 * are redirected, so the user's own ~/.git-workshop stays untouched. Not covered: native menus and
 * dialogs, which CDP cannot reach.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { spawn, spawnSync, ChildProcess } from 'node:child_process';
import { load as parseYaml } from 'js-yaml';
import { bundledToolchain } from '../src/electron/main/toolchain';

const START_TIMEOUT = 120_000; // the portable .exe unpacks the whole toolchain first
const STEP_TIMEOUT = 30_000;

const argv = process.argv.slice(2);
const split = argv.indexOf('--');
const own = split < 0 ? argv : argv.slice(0, split);
const extraArgs = split < 0 ? [] : argv.slice(split + 1);
const shotsAt = own.indexOf('--shots');
const shotsDir = shotsAt < 0 ? undefined : path.resolve(own[shotsAt + 1]);
const executable = path.resolve(own[0] ?? '');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gw-smoke-'));
const home = path.join(root, 'home');
const temp = path.join(root, 'temp');
const userData = path.join(root, 'user-data');

/** One CDP connection to a page or to the browser. */
class Cdp {
  private nextId = 1;
  private readonly pending = new Map<number, (msg: { result?: any; error?: { message: string } }) => void>();

  private constructor(private readonly socket: WebSocket) {
    socket.addEventListener('message', (event) => {
      const msg = JSON.parse(String(event.data));
      this.pending.get(msg.id)?.(msg);
      this.pending.delete(msg.id);
    });
    // Browser.close may drop the connection without a reply: do not wait for the timeout then.
    socket.addEventListener('close', () => {
      for (const settle of this.pending.values()) settle({ error: { message: 'connection closed' } });
      this.pending.clear();
    });
  }

  static connect(url: string): Promise<Cdp> {
    return new Promise((resolve, reject) => {
      const socket = new WebSocket(url);
      socket.addEventListener('open', () => resolve(new Cdp(socket)));
      socket.addEventListener('error', () => reject(new Error(`cannot connect to ${url}`)));
    });
  }

  send(method: string, params: object = {}, timeout = STEP_TIMEOUT): Promise<any> {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`${method} timed out`)), timeout);
      this.pending.set(id, (msg) => {
        clearTimeout(timer);
        if (msg.error) reject(new Error(msg.error.message));
        else resolve(msg.result);
      });
      this.socket.send(JSON.stringify({ id, method, params }));
    });
  }

  /** Evaluates an expression in the page and returns its (awaited) value. */
  async eval(expression: string): Promise<any> {
    const { result, exceptionDetails } = await this.send('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true,
    });
    if (exceptionDetails) throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text);
    return result.value;
  }
}

/** Polls until `probe` yields a truthy value; errors in between count as "not yet". */
async function until<T>(what: string, probe: () => Promise<T> | T, timeout = STEP_TIMEOUT): Promise<NonNullable<T>> {
  const deadline = Date.now() + timeout;
  let last: unknown;
  while (Date.now() < deadline) {
    try {
      const value = await probe();
      if (value) return value as NonNullable<T>;
    } catch (err) {
      last = err;
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`timed out waiting for: ${what}${last ? ` (${String(last)})` : ''}`);
}

const pass = (what: string, detail = '') => console.log(`[smoke] ok   ${what}${detail && ` – ${detail}`}`);

async function run(app: ChildProcess): Promise<void> {
  // With port 0 Chromium picks a free port and writes it to this file.
  const portFile = path.join(userData, 'DevToolsActivePort');
  const port = await until(
    'the app to start',
    () => {
      if (hasExited(app)) throw new Error(`app exited with code ${app.exitCode ?? app.signalCode}`);
      return fs.readFileSync(portFile, 'utf8').split('\n')[0].trim();
    },
    START_TIMEOUT,
  );
  const http = async (route: string) => (await fetch(`http://127.0.0.1:${port}${route}`)).json() as Promise<any>;
  const page = async (name: string) => {
    const target = await until(`the ${name} window`, async () =>
      (await http('/json/list')).find((t: any) => t.type === 'page' && t.url.includes(name)),
    );
    return Cdp.connect(target.webSocketDebuggerUrl);
  };

  const ui = await page('renderer-console');
  pass('app started', (await http('/json/version')).Browser);

  // An exercise that starts without a repo and is completed by a plain `git init`.
  const { id } = parseYaml(fs.readFileSync('exercises/git-init-repo/exercise.yaml', 'utf8')) as { id: string };
  const expected = fs.readdirSync('exercises').filter((d) => fs.existsSync(path.join('exercises', d, 'exercise.yaml')));
  const list = (await until('the exercise list', () => ui.eval('api.listExercises()'))) as { id: string; title: string }[];
  if (list.length !== expected.length) throw new Error(`${list.length} exercises listed, ${expected.length} expected`);
  pass('exercises packaged', String(list.length));

  await ui.eval(`window.__pty = ''; api.onTerminalData((d) => { window.__pty += d; }); true`);
  const title = JSON.stringify(list.find((e) => e.id === id)?.title);
  await until('the exercise row', () =>
    ui.eval(`(() => {
      const row = [...document.querySelectorAll('.exercise-open')].find((b) => b.textContent.includes(${title}));
      row?.click();
      return !!row;
    })()`),
  );
  await until('the shell prompt', async () => (await ui.eval('window.__pty')).includes('$'));
  pass('terminal opened a shell');

  const type = (line: string) => ui.eval(`api.sendInput(${JSON.stringify(line + '\r')}); true`);

  // Read the answer from a file, not the terminal: ConPTY re-renders output with cursor movements.
  await type('{ git --version; command -v git; echo end; } > ~/smoke.txt');
  const sandboxes = path.join(temp, 'git-workshop');
  const answer = await until('the shell to run git', () => {
    for (const dir of fs.readdirSync(sandboxes)) {
      const file = path.join(sandboxes, dir, 'smoke.txt');
      const text = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
      if (text.includes('end')) return text;
    }
    return undefined;
  });
  const [version, gitPath] = answer.split(/\r?\n/);
  if (!version.startsWith('git version')) throw new Error(`no git in the sandbox shell: ${JSON.stringify(answer)}`);
  if (process.platform === 'win32') {
    // The runner has a Git of its own: make sure the shell uses the bundled one. MSYS mounts the
    // bundled toolchain as "/"; the portable app unpacks it below TEMP, which shows up as /tmp/….
    if (!/^(\/tmp\/.+\/resources\/toolchain)?\/(ucrt64|mingw64)\/bin\/git(\.exe)?$/.test(gitPath)) throw new Error(`shell uses a foreign git: ${gitPath}`);
  }
  pass('git in the sandbox shell', `${version} (${gitPath})`);

  await type('git init');
  await until('the exercise to be completed', () =>
    ui.eval(`api.getProgress().then((p) => p[${JSON.stringify(id)}]?.completedCount > 0)`),
  );
  pass('exercise validated and recorded as completed');

  await type('git commit -q --allow-empty -m smoke');
  await ui.eval('api.openGraph().then(() => true)');
  const graph = await page('renderer-graph');
  await until('the commit in the graph', () => graph.eval(`document.querySelectorAll('svg circle').length > 0`));
  pass('graph shows the commit');

  if (shotsDir) {
    fs.mkdirSync(shotsDir, { recursive: true });
    await new Promise((r) => setTimeout(r, 1500)); // let the graph animation settle
    const shoot = async (name: string, target: Cdp) => {
      try {
        const { data } = await target.send('Page.captureScreenshot', { format: 'png' }, 10_000);
        fs.writeFileSync(path.join(shotsDir, `${name}.png`), Buffer.from(data, 'base64'));
        pass(`screenshot ${name}.png`);
      } catch (err) {
        console.warn(`[smoke] no screenshot of ${name}: ${String(err)}`); // e.g. without a display
      }
    };
    await Promise.all([shoot('console', ui), shoot('graph', graph)]);
  }

  const browser = await Cdp.connect((await http('/json/version')).webSocketDebuggerUrl);
  await browser.send('Browser.close').catch(() => undefined);
}

const hasExited = (app: ChildProcess) => app.exitCode !== null || app.signalCode !== null;

/** Last resort if the app did not quit by itself; on Windows including the PTY's child processes. */
function kill(app: ChildProcess): void {
  if (hasExited(app) || !app.pid) return;
  if (process.platform === 'win32') spawnSync('taskkill', ['/pid', String(app.pid), '/T', '/F'], { stdio: 'ignore' });
  else app.kill('SIGKILL');
}

async function main(): Promise<void> {
  if (!own[0] || !fs.existsSync(executable)) throw new Error(`executable not found: ${own[0] ?? '(none given)'}`);
  for (const dir of [home, temp, userData]) fs.mkdirSync(dir, { recursive: true });

  const toolchain = path.join(path.dirname(executable), 'resources', 'toolchain');
  if (process.platform === 'win32' && fs.existsSync(toolchain) && !bundledToolchain(toolchain)) {
    throw new Error(`the packaged toolchain has no usable bash.exe + git.exe: ${toolchain}`);
  }

  console.log(`[smoke] starting ${executable}`);
  const app = spawn(
    executable,
    [
      '--remote-debugging-port=0',
      `--user-data-dir=${userData}`,
      '--disable-backgrounding-occluded-windows',
      '--disable-renderer-backgrounding',
      ...extraArgs,
    ],
    { env: { ...process.env, HOME: home, USERPROFILE: home, TMPDIR: temp, TEMP: temp, TMP: temp }, stdio: 'inherit' },
  );
  app.on('error', (err) => console.error(`[smoke] ${String(err)}`));
  try {
    await run(app);
    await until('the app to quit', () => hasExited(app), 15_000).catch(() => undefined);
  } finally {
    kill(app);
    await until('the app to die', () => hasExited(app), 5_000).catch(() => undefined);
    // Helper processes may hold files for a moment longer; leftovers in the temp dir are harmless.
    try {
      fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
    } catch {
      console.warn(`[smoke] could not remove ${root}`);
    }
  }
}

main().then(
  () => {
    console.log('[smoke] passed.');
    process.exit(0);
  },
  (err) => {
    console.error(`[smoke] FAILED: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  },
);
