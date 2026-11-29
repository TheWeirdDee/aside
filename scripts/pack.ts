/**
 * Builds the plugin for one server address and packs it with the official CLI.
 *
 *   node scripts/pack.ts --origin https://aside.example.org
 *
 * The address is compiled in and written to the network whitelist, so a package
 * works only against the server it was built for.
 */
import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';

const root = join(import.meta.dirname, '..');
const glass = join(root, 'apps', 'glass');
const require = createRequire(import.meta.url);

const flag = process.argv.indexOf('--origin');
const raw = flag > 0 ? process.argv[flag + 1] : process.env.ASIDE_ORIGIN;
if (!raw || !raw.startsWith('https://')) {
  console.error('Give the public server address: node scripts/pack.ts --origin https://your.host');
  process.exit(1);
}
const origin = new URL(raw).origin;

const tool = (name: string, bin: string): string =>
  join(dirname(require.resolve(`${name}/package.json`)), bin);

function run(args: string[], cwd: string, env: Record<string, string> = {}): void {
  const result = spawnSync(process.execPath, args, {
    cwd,
    stdio: 'inherit',
    env: { ...process.env, ...env },
  });
  if (result.status !== 0) process.exit(result.status ?? 1);
}

run([tool('vite', 'bin/vite.js'), 'build'], glass, {
  VITE_ASIDE_ORIGIN: origin,
  VITE_ASIDE_MODE: 'live',
});

interface Manifest {
  version: string;
  permissions: Array<{ name: string; whitelist?: string[] }>;
}
const manifest = JSON.parse(readFileSync(join(glass, 'app.json'), 'utf8')) as Manifest;
const network = manifest.permissions.find((p) => p.name === 'network');
if (!network) throw new Error('app.json has no network permission');
network.whitelist = [origin];

const out = join(root, 'build');
mkdirSync(out, { recursive: true });
const manifestPath = join(out, 'app.json');
writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);

// The SDK does not export its package.json, so read it from disk.
const sdk = JSON.parse(
  readFileSync(
    join(root, 'node_modules', '@evenrealities', 'even_hub_sdk', 'package.json'),
    'utf8',
  ),
) as { version: string };
const file = join(out, `aside-${manifest.version}.ehpk`);
const entry = tool('@evenrealities/evenhub-cli', 'main.js');
run([entry, 'pack', manifestPath, join(glass, 'dist'), '-o', file, '--sdk-ver', sdk.version], root);
console.log(`Packed ${file} (${statSync(file).size} bytes) for ${origin}`);
