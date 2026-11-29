/**
 * The real thing on one computer: the server with the services configured in .env
 * (Telegram by long polling), the plugin and the official simulator.
 * Replies tapped here are really sent. Pass --no-sim to open the simulator yourself.
 */
import { PORTS, startStack } from './lib/processes.ts';

await startStack({ mode: 'live', autoplay: false, simulator: !process.argv.includes('--no-sim') });
console.log(
  [
    '',
    'Aside is running LIVE. A tap in the simulator sends a real Telegram message.',
    `  Server: http://localhost:${PORTS.server}`,
    '  1. In Telegram, send /setup to your bot and open the link on this computer.',
    '  2. Type the pairing code shown in the simulator.',
    '  3. Message yourself from a second account in a chat you gave the bot.',
    'Press Ctrl+C to stop.',
  ].join('\n'),
);
