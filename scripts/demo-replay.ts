/**
 * One command to try Aside without any credentials: sample messages, the real
 * engine, and the official simulator. Pass --no-sim to open the simulator yourself.
 */
import { PORTS, startStack } from './lib/processes.ts';

const simulator = !process.argv.includes('--no-sim');
await startStack({ mode: 'replay', autoplay: true, simulator });
console.log(
  [
    '',
    'Aside replay is running. Sample data only: nothing is sent anywhere.',
    `  Plugin:    http://localhost:${PORTS.glass}`,
    `  Server:    http://localhost:${PORTS.server}`,
    simulator ? '  Simulator: use its Up, Down, Click and Long press controls.' : '',
    `  End the sample meeting: curl -X POST http://localhost:${PORTS.server}/v1/replay/end-meeting`,
    'Press Ctrl+C to stop.',
  ].join('\n'),
);
