/**
 * The phone-side screen inside the Even app (FR-PHONE): connection status, a text
 * mirror of the glasses and recent actions. Uses only textContent.
 */
import { buildPage } from './pages.ts';
import type { State } from './state.ts';

function el(id: string): HTMLElement {
  const node = document.getElementById(id);
  if (!node) throw new Error(`missing #${id}`);
  return node;
}

function setBadge(id: string, ok: boolean | null, text: string): void {
  const node = el(id);
  node.textContent = text;
  node.dataset.ok = ok === null ? '' : String(ok);
}

export function createPhoneView(options: { setupUrl: string; replay: boolean }) {
  const button = el('open-setup');
  const url = el('setup-url');
  button.addEventListener('click', () => {
    // Opening links from the Even WebView is unverified, so the address is also shown.
    window.open(options.setupUrl, '_blank', 'noopener');
    url.textContent = `${options.setupUrl}  (send /setup to the bot for a signed-in link)`;
    url.hidden = false;
  });
  el('replay').hidden = !options.replay;
  let lastMirror = '';
  let lastRecent = '';

  return (state: State): void => {
    const status = state.status;
    const paired = state.phase === 'ready';
    setBadge('b-paired', paired, paired ? 'Paired' : 'Not paired');
    setBadge(
      'b-telegram',
      status ? status.telegram === 'ok' : null,
      !status
        ? '-'
        : status.telegram === 'ok'
          ? 'Connected'
          : status.telegram === 'off'
            ? 'Off'
            : 'No reply permission',
    );
    setBadge(
      'b-calendar',
      status ? status.calendar === 'ok' : null,
      !status ? '-' : status.calendar === 'ok' ? 'Connected' : 'Off',
    );
    setBadge(
      'b-meeting',
      null,
      !status ? '-' : status.meeting.on ? 'In a meeting' : 'Not in a meeting',
    );
    el('b-offline').hidden = state.offlineSince === null;

    const page = buildPage(state, Date.now(), options.replay);
    const mirror = [
      ...page.texts.filter((t) => t.name !== 'status').map((t) => t.content),
      ...(page.list?.items.map((item) => `> ${item}`) ?? []),
      ...page.texts.filter((t) => t.name === 'status').map((t) => t.content),
    ].join('\n');
    if (mirror !== lastMirror) {
      lastMirror = mirror;
      el('mirror').textContent = mirror;
    }

    const recent = JSON.stringify(state.recent);
    if (recent !== lastRecent) {
      lastRecent = recent;
      el('recent-empty').hidden = state.recent.length > 0;
      el('recent').replaceChildren(
        ...state.recent.map((action) => {
          const item = document.createElement('li');
          const time = document.createElement('time');
          time.textContent = new Date(action.at).toLocaleTimeString([], {
            hour: 'numeric',
            minute: '2-digit',
          });
          const text = document.createElement('span');
          text.textContent = action.summary;
          const result = document.createElement('span');
          result.textContent = action.ok ? 'Done' : 'Failed';
          item.append(time, text, result);
          return item;
        }),
      );
    }
  };
}
