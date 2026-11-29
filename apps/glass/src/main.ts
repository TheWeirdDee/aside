/** Boot: bridge, controller and phone view. */
import { waitForEvenAppBridge } from '@evenrealities/even_hub_sdk';
import { createGlasses } from './bridge.ts';
import { createController } from './controller.ts';
import { toInput } from './input.ts';
import { createApi } from './net/api.ts';
import { createPhoneView } from './phone.ts';
import './phone.css';

const origin = import.meta.env.VITE_ASIDE_ORIGIN ?? 'http://localhost:8787';
const replay = import.meta.env.VITE_ASIDE_MODE === 'replay';

async function boot(): Promise<void> {
  const show = createPhoneView({ setupUrl: `${origin}/setup`, replay });
  const glasses = createGlasses(await waitForEvenAppBridge());
  const controller = createController({
    glasses,
    api: createApi(origin),
    replay,
    onChange: show,
  });
  const unsubscribe = glasses.listen((event) => {
    const input = toInput(event);
    if (!input) return;
    controller.input(input);
    if (input.type === 'exit') unsubscribe();
  });
  await controller.start();
  console.log('APP_READY');
}

boot().catch((error: unknown) => {
  console.error('Aside failed to start', error);
  const mirror = document.getElementById('mirror');
  if (mirror) mirror.textContent = 'Aside could not start. Close it and open it again.';
});
