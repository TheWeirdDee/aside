/**
 * End-to-end run on the official simulator in replay mode: real gestures, real
 * server and engine, screenshots of every state. Exits non-zero on a failed check.
 * Usage: npm run e2e [-- --out docs/screens]
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { PORTS, ROOT, startStack } from './lib/processes.ts';

const SIM = `http://127.0.0.1:${PORTS.automation}`;
const SERVER = `http://localhost:${PORTS.server}`;
const outFlag = process.argv.indexOf('--out');
const OUT = resolve(ROOT, outFlag > 0 ? (process.argv[outFlag + 1] ?? '') : 'evidence/screens');

interface ConsoleEntry {
  level: string;
  message: string;
}
interface Sent {
  chatId: number;
  text: string;
}

const results: Array<{ name: string; ok: boolean; detail: string }> = [];
const wait = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

function check(name: string, ok: boolean, detail = ''): void {
  results.push({ name, ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  (${detail})` : ''}`);
}

async function input(action: string, settle = 600): Promise<void> {
  const response = await fetch(`${SIM}/api/input`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action }),
  });
  if (!response.ok) throw new Error(`simulator rejected input ${action}`);
  await wait(settle);
}

async function frame(): Promise<Buffer> {
  return Buffer.from(await (await fetch(`${SIM}/api/screenshot/glasses`)).arrayBuffer());
}

let previous: Buffer = Buffer.alloc(0);

/** Saves the screen and checks that it differs from the last saved one. */
async function shot(name: string, expectChange = true): Promise<void> {
  const image = await frame();
  writeFileSync(join(OUT, `${name}.png`), image);
  if (expectChange) check(`screen changed: ${name}`, !image.equals(previous));
  previous = image;
}

async function server(path: string, body: unknown = {}): Promise<void> {
  await fetch(`${SERVER}${path}`, { method: 'POST', body: JSON.stringify(body) });
}

async function sent(): Promise<Sent[]> {
  const response = await fetch(`${SERVER}/v1/replay/log`);
  return ((await response.json()) as { sent: Sent[] }).sent;
}

async function consoleEntries(): Promise<ConsoleEntry[]> {
  const response = await fetch(`${SIM}/api/console`);
  return ((await response.json()) as { entries: ConsoleEntry[] }).entries;
}

async function untilLog(text: string, timeoutMs = 20_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if ((await consoleEntries()).some((e) => e.message.includes(text))) return true;
    await wait(250);
  }
  return false;
}

async function run(): Promise<void> {
  mkdirSync(OUT, { recursive: true });
  check('plugin boots in the simulator', await untilLog('APP_READY', 60_000));
  await wait(500);
  await shot('01-pair', false);
  // Replay claims the code after three seconds.
  await wait(7_000);
  await shot('02-idle');

  await server('/v1/replay/inject', { index: 0 });
  await wait(1_500);
  await shot('03-card-schedule');
  await input('down');
  await shot('04-card-second-reply');
  await input('up');

  await input('click', 1_000);
  await shot('05-sent-booked');
  const afterBooking = await sent();
  check('one tap sends exactly one reply', afterBooking.length === 1, `${afterBooking.length}`);
  check('booking reply carries the sample link', /meet\.example/.test(afterBooking[0]?.text ?? ''));
  await wait(2_000);
  await shot('06-idle-after-send');

  for (const index of [1, 2, 3]) await server('/v1/replay/inject', { index });
  await wait(1_800);
  await shot('07-card-info-request');
  // "In a call - reply at" is the first reply for this kind of message.
  await input('click', 1_000);
  await shot('08-sent-promise');
  await wait(2_000);
  await shot('09-card-busy-time');

  await input('context_menu', 900);
  await shot('10-context-menu');
  await input('context_menu', 900);

  await input('long_press', 1_500);
  await shot('11-voice-listening');
  await input('long_press_release', 2_000);
  await shot('12-voice-result', false);

  // The last row cancels the draft.
  await input('down', 250);
  await input('down', 250);
  await input('click', 900);
  const beforeBusyTap = (await sent()).length;
  await input('click', 1_000);
  await shot('13-sent-counter');
  check('counter offer sent', (await sent()).length === beforeBusyTap + 1);
  await wait(2_200);
  await shot('14-low-priority-held', false);

  const phone = await fetch(`${SIM}/api/screenshot/webview`);
  if (phone.ok)
    writeFileSync(join(OUT, 'phone-screen.png'), Buffer.from(await phone.arrayBuffer()));

  await server('/v1/replay/end-meeting');
  await wait(1_500);
  await shot('15-after-meeting-digest');
  await input('click', 1_200);
  await shot('16-promise-card');

  // "Need 15 more min" is the second row.
  const beforeSnooze = (await sent()).length;
  await input('down', 250);
  await input('click', 1_000);
  await shot('17-sent-snooze');
  const afterSnooze = await sent();
  check(
    'promise snooze is sent once',
    afterSnooze.length === beforeSnooze + 1 &&
      /15 more minutes/.test(afterSnooze.at(-1)?.text ?? ''),
  );
  await wait(2_200);
  await shot('18-held-card-after-meeting');

  const errors = (await consoleEntries()).filter((e) => e.level === 'error');
  check('no errors on the plugin console', errors.length === 0, errors[0]?.message.slice(0, 200));
  writeFileSync(
    join(OUT, 'replies.json'),
    `${JSON.stringify(
      (await sent()).map((s) => s.text),
      null,
      2,
    )}\n`,
  );
}

const stack = await startStack({ mode: 'replay', autoplay: false, simulator: true });
let failed = false;
try {
  await run();
} catch (error) {
  failed = true;
  console.error(error);
} finally {
  stack.stop();
}
const passed = results.filter((r) => r.ok).length;
console.log(`\n${passed}/${results.length} checks passed. Screens: ${OUT}`);
process.exit(failed || passed !== results.length ? 1 : 0);
