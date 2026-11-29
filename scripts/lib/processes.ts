/** Starts the server, the plugin dev server and the simulator together. */
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const require = createRequire(import.meta.url);

export const PORTS = { server: 8787, glass: 5173, automation: 9898 } as const;

function packageFile(name: string, file: string): string {
  return join(dirname(require.resolve(`${name}/package.json`)), file);
}

function start(label: string, args: string[], env: Record<string, string>, cwd = ROOT) {
  const child = spawn(process.execPath, args, {
    cwd,
    env: { ...process.env, ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const forward = (data: Buffer): void => {
    for (const line of data.toString().split('\n')) {
      if (line.trim()) process.stdout.write(`[${label}] ${line.slice(0, 300)}\n`);
    }
  };
  child.stdout.on('data', forward);
  child.stderr.on('data', forward);
  return child;
}

/** The simulator launcher starts a second process, so the whole tree must go. */
function stopTree(child: ChildProcess): void {
  if (child.pid === undefined || child.exitCode !== null) return;
  if (process.platform === 'win32') {
    spawnSync('taskkill', ['/pid', String(child.pid), '/t', '/f'], { stdio: 'ignore' });
  } else child.kill();
}

async function answers(url: string): Promise<boolean> {
  try {
    await fetch(url, { signal: AbortSignal.timeout(500) });
    return true;
  } catch {
    return false;
  }
}

export async function waitFor(url: string, timeoutMs = 30_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      if ((await fetch(url, { signal: AbortSignal.timeout(2_000) })).ok) return;
    } catch {
      // Not listening yet.
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error(`timed out waiting for ${url}`);
}

export async function startStack(options: {
  /** "live" uses the real services configured in .env. */
  mode: 'live' | 'replay';
  autoplay: boolean;
  simulator: boolean;
  /** Use a deployed server instead of starting one here. */
  origin?: string;
}): Promise<{ stop(): void; children: ChildProcess[] }> {
  const children: ChildProcess[] = [];
  const stop = (): void => {
    for (const child of children) stopTree(child);
  };
  // A leftover process would silently answer in place of the new one.
  const local = options.origin === undefined;
  const origin = options.origin ?? `http://localhost:${PORTS.server}`;
  const urls = [
    ...(local ? [`${origin}/healthz`] : []),
    `http://localhost:${PORTS.glass}/`,
    ...(options.simulator ? [`http://127.0.0.1:${PORTS.automation}/api/ping`] : []),
  ];
  for (const url of urls) {
    if (await answers(url))
      throw new Error(`something is already running at ${url}; stop it first`);
  }
  process.on('exit', stop);
  for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    process.on(signal, () => {
      stop();
      process.exit(0);
    });
  }

  if (local) {
    const entry = join('apps', 'server', 'src', 'index.ts');
    const server =
      options.mode === 'live'
        ? start('server', ['--env-file=.env', entry], { ASIDE_REPLAY: '0' })
        : start('server', [entry], {
            ASIDE_REPLAY: '1',
            PORT: String(PORTS.server),
            REPLAY_AUTOPLAY: options.autoplay ? '1' : '0',
          });
    children.push(server);
  }
  await waitFor(`${origin}/healthz`);

  children.push(
    start(
      'glass',
      [packageFile('vite', 'bin/vite.js'), '--port', String(PORTS.glass), '--strictPort'],
      {
        VITE_ASIDE_MODE: options.mode,
        VITE_ASIDE_ORIGIN: origin,
      },
      join(ROOT, 'apps', 'glass'),
    ),
  );
  await waitFor(`http://localhost:${PORTS.glass}/`);

  if (options.simulator) {
    children.push(
      start(
        'simulator',
        [
          packageFile('@evenrealities/evenhub-simulator', 'bin/index.js'),
          `http://localhost:${PORTS.glass}`,
          '--automation-port',
          String(PORTS.automation),
        ],
        {},
      ),
    );
    await waitFor(`http://127.0.0.1:${PORTS.automation}/api/ping`);
  }
  return { stop, children };
}
