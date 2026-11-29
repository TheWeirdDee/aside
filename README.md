# Aside

**Answer Telegram mid-meeting with one tap.** Aside shows a Telegram direct message on Even
Realities G2 glasses with up to three replies built from your calendar. One tap sends the reply
from your own account, books the call with a Meet link when asked, and turns "I'll get back to you"
into a reminder.

![The loop in the official simulator, sample data](docs/screens/loop.gif)

_Official Even Hub simulator in replay mode: sample messages, sample calendar, nothing sent._

**Demo video:** <https://youtu.be/-ck6_wm5Z74>

Server: <https://aside-production-f9f24ed3.up.railway.app> ([health](https://aside-production-f9f24ed3.up.railway.app/healthz))

Heads Up hackathon (Even Realities × TVM Ventures × Daos Hub) · Messaging & News, and AI
Assistants & Work.

## The problem

The G2 can show a phone notification but cannot answer it. In a meeting, answering means taking the
phone out or dictating aloud, so the sender waits. Aside is for founders, business development
leads and investors who run work on Telegram and spend much of the day in calls.

## On the glasses

| Card                           | Sent                                 | After the meeting                  |
| ------------------------------ | ------------------------------------ | ---------------------------------- |
| ![card](docs/screens/card.png) | ![sent](docs/screens/sent.png)       | ![digest](docs/screens/digest.png) |
| **Busy time**                  | **Promise due**                      | **Voice draft**                    |
| ![busy](docs/screens/busy.png) | ![promise](docs/screens/promise.png) | ![voice](docs/screens/voice.png)   |

- One card at a time: who, what they want, the message, three replies and `Later`.
- Swipe to choose, tap to send. Every action ends in a confirmation that says what happened.
- Hold to speak a short reply. You see the exact text before it can be sent.
- Context menu: mark read, mute for an hour, VIP, unsend (2 minutes), speak, meeting mode.
- Low-priority messages wait until the meeting ends, then appear in a digest with due promises.

## How it works

**Code decides the facts. You send it.**

**Drafted replies.** With a Gemini key, the model reads the incoming message and drafts two short
replies for it. Each is shown on the glasses **word for word** and sent exactly as shown, so you
approve the words by tapping them. Code rejects any draft carrying a link, a figure, a date, money
or credentials; times and availability only ever come from your calendar. Without a key, or when the
model is slow or over its limit (the free tier allows 15 requests a minute), replies come from rules
and templates.

```mermaid
flowchart LR
  TG[Telegram Business] -- webhook --> S[Aside server]
  S -- free/busy, events, Meet --> G[Google Calendar]
  S -. intent and drafts .-> C[Gemini]
  S -- speech to text --> D[Deepgram]
  S -- push over SSE or long poll --> P[Plugin in the Even app]
  P <--> Gl[Even G2 and R1]
  P -- one tap --> S
  S -- sendMessage as you --> TG
```

| Capability                                                  | Service                                         | Code                                                                                                                                                                                     |
| ----------------------------------------------------------- | ----------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Receive chosen chats, reply as the owner, mark read, unsend | Telegram Bot API, Business connection           | [telegram/](apps/server/src/telegram), [actions/](apps/server/src/actions)                                                                                                               |
| Free/busy, current meeting, booking with Meet, reminders    | Google Calendar v3                              | [google/](apps/server/src/google)                                                                                                                                                        |
| Slots, reply plan, validation, templates                    | Plain code                                      | [engine/](apps/server/src/engine)                                                                                                                                                        |
| Intent and drafted replies                                  | Gemini Flash-Lite (optional), rules as fallback | [classify.ts](apps/server/src/engine/classify.ts), [validate.ts](apps/server/src/engine/validate.ts), [llm/](apps/server/src/llm), [heuristics.ts](apps/server/src/engine/heuristics.ts) |
| Push-to-talk                                                | Even Hub microphone, Deepgram nova-3            | [audio.ts](apps/glass/src/audio.ts), [voice.ts](apps/server/src/actions/voice.ts)                                                                                                        |
| Glasses screens, input, context menu                        | Even Hub SDK 0.0.16                             | [pages.ts](apps/glass/src/pages.ts), [controller.ts](apps/glass/src/controller.ts)                                                                                                       |
| Text fitting                                                | `@evenrealities/pretext`                        | [glassesText.ts](packages/shared/src/glassesText.ts)                                                                                                                                     |

Decisions that make it safe to tap without reading twice:

- **Code computes availability.** The model never sees your calendar and cannot choose a time.
- **No hidden text.** A drafted reply is the row you read; there is nothing else to send. A message
  that tries to steer the model can at most suggest short words you would have to choose.
- **Calendar replies are written by code**, so a row about time always does what it says.
- **Facts are re-checked at the tap.** A slot that filled up is not offered or booked.
- **Never twice.** A compare-and-set on the card and an idempotency key guard each send. If
  Telegram gives no answer, Aside says "check Telegram" and does not retry.
- **Degrades honestly.** No model: deterministic templates. No calendar: no claims about time. No
  speech service: one-tap replies still work.

## Try it in two minutes (no accounts or keys)

Needs Node 22.18 or newer. The simulator runs on Windows, macOS and Linux with a display.

```bash
git clone https://github.com/TheWeirdDee/aside && cd aside
npm ci
npm run demo:replay
```

This starts the real server and engine with sample messages, the plugin, and the official
simulator. The status line says `REPLAY`; no Telegram, Google, Gemini or Deepgram call is made.
In the simulator use Up, Down, Click, Long press and the context menu. To see the after-meeting
flow:

```bash
curl -X POST http://localhost:8787/v1/replay/end-meeting
```

## Run it for real

There are two jobs: whoever **runs the server** configures the services once, and each **user**
connects their own accounts on the setup page.

### 1. Server owner, once

1. `cp .env.example .env` and fill it in (see the comments there).
2. **Telegram.** In [@BotFather](https://t.me/BotFather) create a bot and enable Business Mode. Put
   the token and username in `.env`.
3. **Google** (free for this use; no payment is needed to enable the Calendar API). In Google Cloud
   Console:
   1. **APIs & Services → Library:** enable **Google Calendar API**.
   2. **Google Auth Platform → Branding / Audience:** user type **External**, publishing status
      **Testing**.
   3. **Audience → Test users → Add users:** add every Gmail that will connect a calendar,
      including your own. Any other account gets `Error 403: access_denied`.
   4. **Clients → Create client:** type **Web application**, authorised redirect URI
      `<ASIDE_ORIGIN>/auth/google/callback`. Put the client ID and secret in `.env`.
4. Optional: `DEEPGRAM_API_KEY` for voice, `GEMINI_API_KEY` (free from Google AI Studio) for drafted replies.
5. Start it: `npm run demo:live` runs the server (long polling), the plugin and the simulator on
   one computer. For a hosted server see below. A tap in either sends a real message.

### 2. Each user

1. Send `/setup` to the bot and open the link. It works once and expires after 15 minutes.
2. **Telegram:** Settings → Telegram Business → Chatbots → add the bot → choose selected chats →
   allow _Reply to messages_ (required). _Mark messages as read_ and _Delete sent messages_ (for
   unsend) are optional.
3. **Google Calendar:** a separate sign-in. If Google says the app is not verified, choose
   _Continue_; tick both calendar permissions.
4. **Pair the glasses:** open Aside on the G2 (in the simulator, the **Glasses Display** window)
   and type its six-character code into the setup page.
5. **Test:** message yourself from a second account in a selected chat, then tap a reply. Check that
   it arrives from your account.

### Troubleshooting

| You see                                      | Cause and fix                                                                                                                               |
| -------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| `Error 403: access_denied`, "Access blocked" | Your Gmail is not a test user. Server owner: Audience → Test users → Add users                                                              |
| `redirect_uri_mismatch`                      | The OAuth client's redirect URI must equal `<ASIDE_ORIGIN>/auth/google/callback` exactly                                                    |
| Telegram "Not connected" on the setup page   | A new server learns the connection from Telegram's next update: send a message to a selected chat, or remove and add the bot under Chatbots |
| "Setup link expired"                         | Send `/setup` again                                                                                                                         |
| Pairing code rejected                        | Codes last 10 minutes; use the one on screen now                                                                                            |
| No card appears                              | The chat must be one you selected, not muted, and the message under 24 hours old                                                            |
| Replies have no times                        | Google Calendar is not connected                                                                                                            |
| Telegram does not link a `localhost` address | Use the **Copy setup link** button and open it on the same computer                                                                         |

### On a server

Requires HTTPS. Set `NODE_ENV=production`, `TG_UPDATE_MODE=webhook`, the two webhook secrets, then
use [deploy/aside.service](deploy/aside.service), [deploy/Caddyfile](deploy/Caddyfile) and
[deploy/backup.sh](deploy/backup.sh), and register the webhook:

```bash
npm ci --omit=dev
node --env-file=.env scripts/webhook.ts set
curl https://your.host/healthz
```

### On Railway

1. Create a service from this repository. Railway builds it and runs `npm start`.
2. Attach a volume at `/data` and generate a domain on port `8787`.
3. Set `NODE_ENV=production`, `NPM_CONFIG_INCLUDE=dev`, `HOST=0.0.0.0`, `PORT=8787`,
   `ASIDE_ORIGIN=https://<domain>`, `DATABASE_PATH=/data/aside.db`, `TG_UPDATE_MODE=webhook`, and
   the secrets listed in [.env.example](.env.example).
4. Redeploy, check `/healthz`, then register the webhook with
   `railway run -- node scripts/webhook.ts set`.

Run one replica: the database and rate limits live in the process.

Set the start command to `node apps/server/src/index.ts` (on Railway, the variable
`RAILPACK_START_CMD`). Starting through `npm` makes every normal replacement look like a crash.

The hosted server above uses Google testing mode, so only listed test users can connect a
calendar there. To try Aside without accounts, use replay mode.

To drive the simulator against a deployed server:
`npm run demo:live -- --origin https://your.host`

### Package for the glasses

```bash
npm run pack:ehpk -- --origin https://your.host
```

Writes `build/aside-1.0.0.ehpk` with that host as the only network permission.

## Verify

| Command                                | What it checks                                                                    |
| -------------------------------------- | --------------------------------------------------------------------------------- |
| `npm test`                             | 217 unit and integration tests against fake Telegram, Google, Gemini and Deepgram |
| `npm run e2e`                          | 21 checks on the official simulator with real gestures and screenshots            |
| `npm run lint` and `npm run typecheck` | ESLint, Prettier, strict TypeScript                                               |
| `npm run check:secrets`                | credential patterns and local `.env` values in tracked files                      |
| `npm run evidence`                     | latency and reply choices from your own action log                                |
| `git config core.hooksPath .githooks`  | runs the secret check before every commit                                         |

## Results

Measured on 29 November 2026, Windows 11, Node 24, simulator 0.9.5.

| Check                                                                                | Status                                                    |
| ------------------------------------------------------------------------------------ | --------------------------------------------------------- |
| Unit and integration tests                                                           | 217 of 217 pass                                           |
| Simulator end-to-end, replay mode                                                    | 21 of 21 checks pass                                      |
| `.ehpk` packaging with Even Hub CLI 0.2.0                                            | passes, minimum app version 2.2.10                        |
| `npm audit`                                                                          | no known vulnerabilities                                  |
| Hosted server: health, webhook registered, unauthenticated calls refused             | verified live                                             |
| Telegram bot reachable, Business Mode on                                             | verified live (`getMe`)                                   |
| Business connection delivered, with reply, read and delete rights stored             | verified live                                             |
| Real incoming messages from a selected chat drafted into cards                       | verified live                                             |
| Reply sent from a tap through the Business connection, accepted by Telegram          | verified live, 1 send, 157 ms tap to sent on the server   |
| Promise reminder created in Google Calendar from that tap                            | verified live (result reported by the app)                |
| Replies shown in the owner's Telegram chat as the owner's own message                | verified live                                             |
| Reply as seen on the recipient's side                                                | **awaiting confirmation**                                 |
| Deepgram transcription of a synthetic 2.6 s clip, 3 runs, 0.4 to 1.3 s               | verified live                                             |
| Google client and redirect address accepted by Google                                | verified live                                             |
| Meeting booked in Google Calendar and Meet link sent from one tap                    | verified live, 1 booking, 1.6 s tap to sent on the server |
| Next meeting shown on the idle screen                                                | verified live                                             |
| Spoken reply: computer microphone, simulator, transcribed, shown, then sent by a tap | verified live, 1 send, 138 ms tap to sent on the server   |
| Gemini drafted replies from made-up messages, free tier                              | verified live, usually about 1 s, some calls slower       |
| Gemini drafts on a real incoming message, shown on the simulator                     | verified live                                             |
| Physical G2 and R1 hardware                                                          | **not tested** (simulator only)                           |

Three live sends are not a sample: no latency or reply-acceptance figures are claimed yet.

## Privacy and safety

- Only the chats you select in Telegram reach Aside. Muted chats make no cards.
- Message text, drafts and push payloads are encrypted with AES-256-GCM and deleted within 24
  hours. Audio is never stored.
- Device tokens, setup links and pairing codes are stored only as hashes. Links work once.
- Logs carry ids, kinds and timings: no message text, tokens or links.
- `/delete` in the bot, or the setup page, revokes Google access and removes every row. Remove the
  bot in Telegram under Business → Chatbots to finish.
- Processors: Telegram; Google (free/busy and the events Aside creates); Google Gemini (message text, to label it and draft replies; on the free tier Google may use that text to improve its products) and Deepgram (spoken replies) when enabled.
- No payments, wallets or autonomous actions.

## What existed before 23 November

No code. Public libraries and APIs only: Even Hub SDK, pretext, CLI and simulator; Telegram Bot
API through grammY; Google Calendar; Gemini API; Deepgram; Hono; better-sqlite3; zod; pino;
Vite; Vitest.

## Limitations

Aside is a session app: it shows cards only while open on the glasses (promises also become
calendar reminders). Telegram Business covers private chats, and replies only to chats active in the
last 24 hours. Replies are drafted in English when the model is unavailable. The server is a single
process with SQLite. Opening the setup link from inside the Even app WebView is unverified, so the
address is also shown as text.

## Licence

[MIT](LICENSE)
