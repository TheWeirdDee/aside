/**
 * The real thing: the plugin and the official simulator against either a server
 * started here with the services in .env (Telegram by long polling), or a deployed
 * one. Replies tapped here are really sent.
 *
 *   node scripts/demo-live.ts [--origin https://your.host] [--no-sim]
 */
import { PORTS, startStack } from './lib/processes.ts';

const flag = process.argv.indexOf('--origin');
const given = flag > 0 ? process.argv[flag + 1] : undefined;
if (flag > 0 && !given?.startsWith('https://')) {
  console.error('--origin needs an https address');
  process.exit(1);
}
const origin = given === undefined ? undefined : new URL(given).origin;

await startStack({
  mode: 'live',
  autoplay: false,
  simulator: !process.argv.includes('--no-sim'),
  ...(origin === undefined ? {} : { origin }),
});
console.log(
  [
    '',
    'Aside is running LIVE. A tap in the simulator sends a real Telegram message.',
    `  Server: ${origin ?? `http://localhost:${PORTS.server}`}`,
    origin === undefined
      ? '  1. In Telegram, send /setup to your bot and open the link on this computer.'
      : '  1. In Telegram, send /setup to your bot and tap the button (any device).',
    '  2. Type the pairing code shown in the simulator.',
    '  3. Message yourself from a second account in a chat you gave the bot.',
    'Press Ctrl+C to stop.',
  ].join('\n'),
);
