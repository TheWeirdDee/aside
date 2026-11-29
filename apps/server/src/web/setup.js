// @ts-check
/** The setup page. Text is only ever assigned through textContent. */

/**
 * @typedef {{
 *   name: string, botUsername: string,
 *   telegram: { connected: boolean, canReply: boolean, canRead: boolean, canDelete: boolean, chatsSeen: number },
 *   google: { available: boolean, connected: boolean, timeZone: string | null },
 *   voice: { available: boolean },
 *   waiting: number,
 *   devices: Array<{ id: string, createdAt: number, lastSeenAt: number | null }>,
 *   prefs: { workDays: number[], workStart: string, workEnd: string, defaultCallMins: number,
 *     clock: string, showTzInReplies: boolean, hideMeetingTitles: boolean, tzOverride: string | null,
 *     browserTz: string | null },
 *   chats: Array<{ chatId: number, name: string, vip: boolean }>
 * }} State
 */

const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const REFRESH_MS = 2500;
const NOTICE_MS = 6000;
const SAVED_MS = 2500;
const NOTICES = /** @type {Record<string, string>} */ ({
  '#calendar-ok': 'Google Calendar is connected.',
  '#calendar-error': 'Google sign-in did not finish. Try again.',
  '#calendar-scopes': 'Aside needs both calendar permissions. Try again and leave both ticked.',
  '#calendar-unavailable': 'Google sign-in is not configured on this server.',
  '#link-expired': 'That setup link has expired or was already used.',
});

/**
 * @template {HTMLElement} [T=HTMLElement]
 * @param {string} id
 * @returns {T}
 */
function el(id) {
  const node = document.getElementById(id);
  if (!node) throw new Error(`missing #${id}`);
  return /** @type {T} */ (node);
}

class RequestError extends Error {
  /** @param {number} status @param {string} message */
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

/**
 * @param {string} path
 * @param {{ method?: string, body?: unknown }} [options]
 * @returns {Promise<any>}
 */
async function api(path, options = {}) {
  let response;
  try {
    response = await fetch(`/api/setup/${path}`, {
      method: options.method ?? 'GET',
      headers: options.body === undefined ? {} : { 'Content-Type': 'application/json' },
      ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
    });
  } catch {
    throw new RequestError(0, 'No connection. Check your network.');
  }
  const data = await response.json().catch(() => null);
  if (!response.ok) {
    throw new RequestError(response.status, data?.error?.message ?? 'Something went wrong.');
  }
  return data;
}

/** @param {string} id @param {string} message */
function show(id, message) {
  const node = el(id);
  node.textContent = message;
  node.hidden = message === '';
}

let noticeTimer = 0;

/** A message fixed to the bottom of the screen, wherever the page is scrolled. */
function notify(/** @type {string} */ message, stay = false) {
  window.clearTimeout(noticeTimer);
  show('notice', message);
  if (!stay) noticeTimer = window.setTimeout(() => show('notice', ''), NOTICE_MS);
}

/** @param {string} key @param {boolean} ok @param {string} label */
function setState(key, ok, label) {
  const node = document.querySelector(`[data-state="${key}"]`);
  if (!node) return;
  node.textContent = ok ? `✓ ${label}` : label;
  node.setAttribute('data-ok', String(ok));
}

/** @type {State | null} */
let state = null;
let formsFilled = false;
/** The step opened automatically, so a step the user opens stays open. */
let openedStep = '';
let devicesKey = '';

/** @param {State} s */
function renderTelegram(s) {
  const t = s.telegram;
  const ready = t.connected && t.canReply;
  setState(
    'telegram',
    ready,
    ready ? 'Connected' : t.connected ? 'Reply permission off' : 'Not connected',
  );
  el('bot-name').textContent = `@${s.botUsername}`;
  const rights = el('rights');
  rights.replaceChildren(
    ...[
      ['Connection', t.connected, ''],
      ['Reply to messages', t.canReply, 'needed'],
      ['Mark messages as read', t.canRead, 'optional'],
      ['Delete sent messages', t.canDelete, 'optional, for Unsend'],
      [`Chats seen so far: ${t.chatsSeen}`, null, ''],
    ].map(([label, on, hint]) => {
      const item = document.createElement('li');
      const name = document.createElement('span');
      name.textContent = hint ? `${label} (${hint})` : String(label);
      const value = document.createElement('span');
      value.textContent = on === null ? '' : on ? 'On' : 'Off';
      item.append(name, value);
      return item;
    }),
  );
}

/** @param {State} s */
function renderCalendar(s) {
  const { available, connected, timeZone } = s.google;
  setState(
    'calendar',
    connected,
    connected ? 'Connected' : available ? 'Not connected' : 'Unavailable',
  );
  const inApp = /Telegram|Instagram|FBAN|FBAV|Line\/|; wv\)/i.test(navigator.userAgent);
  el('calendar-about').hidden = !available;
  el('calendar-unavailable').hidden = available;
  el('in-app').hidden = !(available && !connected && inApp);
  el('google-connect').hidden = !(available && !connected && !inApp);
  el('google-disconnect').hidden = !connected;
  el('calendar-help').hidden = !(available && !connected);
  show('calendar-zone', connected && timeZone ? `Calendar time zone: ${timeZone}` : '');
}

/** @param {State} s */
function renderDevices(s) {
  const count = s.devices.length;
  setState('glasses', count > 0, count > 0 ? 'Paired' : 'Not paired');
  const key = JSON.stringify(s.devices);
  if (key === devicesKey) return;
  devicesKey = key;
  el('devices').replaceChildren(
    ...s.devices.map((device) => {
      const item = document.createElement('li');
      const text = document.createElement('span');
      const seen = device.lastSeenAt
        ? `last seen ${new Date(device.lastSeenAt).toLocaleString()}`
        : 'not used yet';
      text.textContent = `Glasses paired ${new Date(device.createdAt).toLocaleDateString()}, ${seen}`;
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'quiet small';
      button.textContent = 'Remove';
      button.addEventListener('click', () => {
        button.disabled = true;
        void run(() => api(`devices/${encodeURIComponent(device.id)}/revoke`, { method: 'POST' }));
      });
      item.append(text, button);
      return item;
    }),
  );
}

/**
 * @param {string} label @param {boolean} checked @param {string} name @param {number} value
 */
function checkbox(label, checked, name, value) {
  const wrapper = document.createElement('label');
  wrapper.className = 'check';
  const input = document.createElement('input');
  input.type = 'checkbox';
  input.name = name;
  input.value = String(value);
  input.checked = checked;
  wrapper.append(input, document.createTextNode(label));
  return wrapper;
}

/** @param {State} s */
function fillForms(s) {
  const form = /** @type {HTMLFormElement} */ (el('prefs-form'));
  const field = (/** @type {string} */ name) =>
    /** @type {HTMLInputElement} */ (form.elements.namedItem(name));
  el('days').replaceChildren(
    ...DAYS.map((day, i) => checkbox(day, s.prefs.workDays.includes(i), 'workDays', i)),
  );
  const zones = /** @type {HTMLSelectElement} */ (form.elements.namedItem('tzOverride'));
  for (const zone of Intl.supportedValuesOf('timeZone')) zones.add(new Option(zone, zone));
  field('workStart').value = s.prefs.workStart;
  field('workEnd').value = s.prefs.workEnd;
  field('defaultCallMins').value = String(s.prefs.defaultCallMins);
  field('clock').value = s.prefs.clock;
  zones.value = s.prefs.tzOverride ?? '';
  field('showTzInReplies').checked = s.prefs.showTzInReplies;
  field('hideMeetingTitles').checked = s.prefs.hideMeetingTitles;
}

/** @type {string} */
let chatsKey = '';

/** @param {State} s */
function renderVips(s) {
  const key = s.chats.map((c) => c.chatId).join(',');
  if (key === chatsKey) return;
  chatsKey = key;
  el('vip-field').hidden = s.chats.length === 0;
  el('vips').replaceChildren(
    ...s.chats.map((chat) => checkbox(chat.name, chat.vip, 'vip', chat.chatId)),
  );
}

/** @param {State} s */
function render(s) {
  renderTelegram(s);
  renderCalendar(s);
  renderDevices(s);
  renderVips(s);
  if (!formsFilled) {
    formsFilled = true;
    fillForms(s);
  }
  renderProgress(s);
  renderTryIt(s);
}

/** @param {State} s */
function renderTryIt(s) {
  show(
    'waiting',
    s.waiting === 0
      ? ''
      : s.waiting === 1
        ? 'A message is waiting on your glasses now. Go to step 3.'
        : `${s.waiting} messages are waiting on your glasses now. Go to step 3.`,
  );
  el('day-off').hidden = s.prefs.workDays.includes(new Date().getDay());
}

/** @param {State} s */
function renderProgress(s) {
  // A step this server cannot offer never holds the others up.
  const steps = [
    {
      id: 'step-telegram',
      next: 'connect Telegram',
      done: s.telegram.connected && s.telegram.canReply,
    },
    ...(s.google.available || s.google.connected
      ? [{ id: 'step-calendar', next: 'connect your calendar', done: s.google.connected }]
      : []),
    { id: 'step-glasses', next: 'pair your glasses', done: s.devices.length > 0 },
  ];
  const next = steps.find((step) => !step.done);
  // Open the next step once, and again each time it changes.
  if (next && next.id !== openedStep) {
    for (const step of steps) {
      /** @type {HTMLDetailsElement} */ (el(step.id)).open = step.id === next.id;
    }
  } else if (!next && openedStep !== '') {
    for (const step of steps) /** @type {HTMLDetailsElement} */ (el(step.id)).open = false;
  }
  openedStep = next?.id ?? '';
  el('meter').replaceChildren(
    ...steps.map((step) => {
      const segment = document.createElement('span');
      segment.dataset.done = String(step.done);
      return segment;
    }),
  );
  el('done').hidden = next !== undefined;
  const count = steps.filter((step) => step.done).length;
  show('summary', next ? `Next: ${next.next} (${count} of ${steps.length} done)` : 'All done');
}

function signedOut() {
  el('loading').hidden = true;
  el('setup').hidden = true;
  el('signed-out').hidden = false;
  state = null;
}

async function refresh() {
  try {
    const next = /** @type {State} */ (await api('state'));
    state = next;
    el('loading').hidden = true;
    el('setup').hidden = false;
    render(next);
    return true;
  } catch (error) {
    if (error instanceof RequestError && error.status === 401) {
      signedOut();
      return false;
    }
    el('loading').textContent = error instanceof Error ? error.message : 'Cannot load.';
    el('loading').hidden = false;
    return true;
  }
}

/** Runs an action, reports its failure and refreshes. @param {() => Promise<unknown>} action */
async function run(action) {
  try {
    await action();
  } catch (error) {
    notify(error instanceof Error ? error.message : 'Something went wrong.');
  }
  devicesKey = '';
  await refresh();
}

function bindForms() {
  const pairForm = /** @type {HTMLFormElement} */ (el('pair-form'));
  const code = /** @type {HTMLInputElement} */ (el('code'));
  pairForm.addEventListener('submit', (event) => {
    event.preventDefault();
    const button = /** @type {HTMLButtonElement} */ (pairForm.querySelector('button'));
    if (code.value.replace(/[^a-z0-9]/gi, '').length !== 6) {
      show('pair-error', 'The code has six characters.');
      return;
    }
    button.disabled = true;
    show('pair-error', '');
    api('pair', { method: 'POST', body: { code: code.value } })
      .then(async () => {
        code.value = '';
        notify('Paired. Your glasses will update in a few seconds.');
        await refresh();
      })
      .catch((error) => show('pair-error', error.message))
      .finally(() => {
        button.disabled = false;
      });
  });

  const prefs = /** @type {HTMLFormElement} */ (el('prefs-form'));
  prefs.addEventListener('submit', (event) => {
    event.preventDefault();
    const data = new FormData(prefs);
    const body = {
      workDays: data.getAll('workDays').map(Number),
      workStart: String(data.get('workStart')),
      workEnd: String(data.get('workEnd')),
      defaultCallMins: Number(data.get('defaultCallMins')),
      clock: String(data.get('clock')),
      showTzInReplies: data.has('showTzInReplies'),
      hideMeetingTitles: data.has('hideMeetingTitles'),
      tzOverride: String(data.get('tzOverride')) || null,
      browserTz: Intl.DateTimeFormat().resolvedOptions().timeZone,
      vipChatIds: data.getAll('vip').map(Number),
    };
    if (body.workStart >= body.workEnd) {
      show('prefs-error', 'The work day must end after it starts.');
      return;
    }
    show('prefs-error', '');
    const button = /** @type {HTMLButtonElement} */ (prefs.querySelector('button[type="submit"]'));
    const label = 'Save preferences';
    button.disabled = true;
    button.textContent = 'Saving…';
    api('prefs', { method: 'PUT', body })
      .then(() => {
        button.textContent = '✓ Saved';
        notify('Preferences saved. Waiting replies are being updated.');
        void refresh();
        window.setTimeout(() => (button.textContent = label), SAVED_MS);
      })
      .catch((error) => {
        button.textContent = label;
        show('prefs-error', error.message);
      })
      .finally(() => {
        button.disabled = false;
      });
  });

  el('google-disconnect').addEventListener('click', () => {
    if (!window.confirm('Disconnect Google Calendar? Time-based replies will stop.')) return;
    void run(() => api('google/disconnect', { method: 'POST' }));
  });

  const remove = /** @type {HTMLFormElement} */ (el('delete-form'));
  const confirmation = /** @type {HTMLInputElement} */ (el('confirm'));
  const removeButton = /** @type {HTMLButtonElement} */ (remove.querySelector('button'));
  confirmation.addEventListener('input', () => {
    removeButton.disabled = confirmation.value !== 'DELETE';
  });
  remove.addEventListener('submit', (event) => {
    event.preventDefault();
    if (confirmation.value !== 'DELETE') return;
    removeButton.disabled = true;
    api('delete', { method: 'POST', body: { confirm: 'DELETE' } })
      .then((result) => {
        signedOut();
        const google = result.revoked
          ? ''
          : ' Google did not confirm revocation: remove Aside at myaccount.google.com/permissions.';
        notify(`Your data is deleted.${google} ${result.hint}`, true);
      })
      .catch((error) => {
        removeButton.disabled = false;
        notify(error.message);
      });
  });
}

/** Records the browser zone once, for users without a connected calendar. */
async function reportTimeZone() {
  if (!state || state.prefs.browserTz) return;
  const browserTz = Intl.DateTimeFormat().resolvedOptions().timeZone;
  await api('prefs', { method: 'PUT', body: { ...state.prefs, browserTz } }).catch(() => {});
}

function schedule() {
  window.setTimeout(async () => {
    if (document.visibilityState === 'visible' && !(await refresh())) return;
    schedule();
  }, REFRESH_MS);
}

async function main() {
  const arrival = NOTICES[window.location.hash];
  if (arrival) notify(arrival);
  if (window.location.hash) history.replaceState(null, '', window.location.pathname);
  bindForms();
  if (!(await refresh())) return;
  await reportTimeZone();
  schedule();
}

void main();
