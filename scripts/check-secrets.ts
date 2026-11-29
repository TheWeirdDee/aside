/**
 * Blocks commits that contain secrets or private files (SEC-01). Checks known
 * credential shapes and the exact values in the local .env. Never prints a match.
 *
 *   node scripts/check-secrets.ts            every tracked and staged file
 *   node scripts/check-secrets.ts --staged   what is about to be committed
 *   node scripts/check-secrets.ts --history  every blob in git history
 */
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const ROOT = join(import.meta.dirname, '..');

const PATTERNS: ReadonlyArray<[string, RegExp]> = [
  ['Telegram bot token', /\b\d{8,10}:[A-Za-z0-9_-]{35}\b/],
  ['Anthropic key', /sk-ant-[A-Za-z0-9_-]{20,}/],
  ['Google client secret', /GOCSPX-[A-Za-z0-9_-]{20,}/],
  ['Google API key', /AIza[0-9A-Za-z_-]{35}/],
  ['Google AI Studio key', /\bAQ\.[A-Za-z0-9_-]{40,}/],
  ['Google refresh token', /\b1\/\/0[A-Za-z0-9_-]{40,}/],
  ['GitHub token', /\bgh[pousr]_[A-Za-z0-9]{36,}/],
  ['private key', /-----BEGIN [A-Z ]*PRIVATE KEY-----/],
];

const FORBIDDEN_PATHS = [
  /(^|\/)\.env(\.(?!example$)[^/]*)?$/,
  /PRD[^/]*\.md$/i,
  /(^|\/)(RESEARCH_NOTES|SPONSOR_BEHAVIOUR)\.md$/i,
  /(PLAN|REPORT)[^/]*\.md$/,
  /(^|\/)private\//,
  /\.(db|db-wal|db-shm|sqlite|pem|p12|key|ehpk)$/,
];

const SENSITIVE = /(TOKEN|SECRET|KEY|PASSWORD)/;

function localSecrets(): Array<[string, string]> {
  const file = join(ROOT, '.env');
  if (!existsSync(file)) return [];
  return readFileSync(file, 'utf8')
    .split('\n')
    .flatMap((line): Array<[string, string]> => {
      const match = /^([A-Z0-9_]+)=(.+)$/.exec(line.trim());
      if (!match) return [];
      const [, name = '', value = ''] = match;
      return SENSITIVE.test(name) && value.length >= 12 ? [[name, value]] : [];
    });
}

const git = (...args: string[]): string =>
  execFileSync('git', args, { cwd: ROOT, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });

const lines = (output: string): string[] => output.split('\n').filter(Boolean);

function targets(mode: string): Array<{ path: string; read: () => string }> {
  if (mode === '--history') {
    return lines(git('rev-list', '--all', '--objects')).flatMap((entry) => {
      const [hash = '', ...rest] = entry.split(' ');
      const path = rest.join(' ');
      if (!path || git('cat-file', '-t', hash).trim() !== 'blob') return [];
      return [{ path, read: () => git('cat-file', '-p', hash) }];
    });
  }
  const staged = lines(git('diff', '--cached', '--name-only', '--diff-filter=ACMR'));
  if (mode === '--staged') {
    // Read the staged version, which may differ from the working copy.
    return staged.map((path) => ({ path, read: () => git('show', `:${path}`) }));
  }
  const all = new Set([...lines(git('ls-files')), ...staged]);
  return [...all]
    .filter((path) => existsSync(join(ROOT, path)))
    .map((path) => ({ path, read: () => readFileSync(join(ROOT, path), 'utf8') }));
}

const mode = process.argv[2] ?? '--all';
const secrets = localSecrets();
const findings: string[] = [];
const files = targets(mode);

for (const { path, read } of files) {
  if (FORBIDDEN_PATHS.some((p) => p.test(path))) findings.push(`${path}: private file`);
  const content = read();
  for (const [index, line] of content.split('\n').entries()) {
    for (const [label, pattern] of PATTERNS) {
      if (pattern.test(line)) findings.push(`${path}:${index + 1}: ${label}`);
    }
    for (const [name, value] of secrets) {
      if (line.includes(value)) findings.push(`${path}:${index + 1}: value of ${name} from .env`);
    }
  }
}

if (findings.length > 0) {
  console.error(`Secret check failed:\n  ${[...new Set(findings)].join('\n  ')}`);
  process.exit(1);
}
console.log(
  `Secret check passed: ${files.length} files (${mode.slice(2) || 'all'}), ` +
    `${PATTERNS.length} patterns, ${secrets.length} local values.`,
);
