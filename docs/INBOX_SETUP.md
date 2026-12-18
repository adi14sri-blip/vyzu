# Vyzu Inbox — Rocket.Chat + Signal setup

Vyzu Inbox can mirror and send messages through **Rocket.Chat** and **Signal** at the same time, alongside native Vyzu conversations. This guide walks through every credential and manual step.

## How it works

| | Rocket.Chat | Signal |
|---|---|---|
| Credentials in `.env` | `ROCKETCHAT_URL` + password login (`ROCKETCHAT_USER`, `ROCKETCHAT_PASSWORD`) **or** personal access token (`ROCKETCHAT_AUTH_TOKEN`, `ROCKETCHAT_USER_ID`) | `SIGNAL_API_URL` + `SIGNAL_NUMBER` |
| Incoming | Polls `rooms.get` and `im/channels/groups.messages` every `ROCKETCHAT_SYNC_INTERVAL_MS` (default 20 s) | Continuous stream from signal-cli-rest-api: HTTP long-poll (`/v1/receive/{number}`, `normal`/`native` modes) or WebSocket (`json-rpc*` modes) |
| Outgoing | `POST /api/v1/chat.postMessage` | `POST /v2/send` |
| Conversations | Direct messages and private/public groups you are a member of | Direct chats and groups |
| Verification | Authenticates (`/me` or `/login`) and reads `/rooms.get` | `GET /v1/about`, `GET /v1/accounts`, `GET /v1/groups/{number}` |

Both integrations belong to one Vyzu **inbox owner** (`INBOX_OWNER_EMAIL`; if blank, the oldest non-deleted user is used). Only that user can sync, verify or configure the connected accounts.

All integration env vars are optional; when unset, the Inbox keeps working with native Vyzu conversations only. The API must be restarted after editing `.env` manually — except for Rocket.Chat token activation from the Inbox UI, which writes `.env` and hot-swaps credentials without a restart.

---

## Prerequisites

- Postgres and Redis running (already the case locally).
- API running: `npm run dev` from the repo root (default `http://localhost:4100/v1`).
- A Rocket.Chat workspace URL and account.
- A Signal account and a reachable [signal-cli-rest-api](https://github.com/bbernhard/signal-cli-rest-api) instance.

---

## Part 1 — Rocket.Chat

### 1.1 Set the server URL and username/password

Edit the root `.env`:

```dotenv
INBOX_OWNER_EMAIL=maya@vyzu.local        # optional; defaults to the oldest Vyzu user
ROCKETCHAT_URL=https://chat.example.com  # no trailing slash, no /api/v1
ROCKETCHAT_USER=your.rocketchat.username # username, not email
ROCKETCHAT_PASSWORD=your-password
```

Restart the API if it was already running (`npm run dev` restarts automatically on source changes; `.env` changes need a restart).

Check the connection:

```bash
npm run inbox:verify
```

Expected:

```
✓ Rocket.Chat connected at https://chat.example.com
  auth: username/password
  user: @your.rocketchat.username (<userId>)
  rooms visible: N
```

You can also use **Test connections** in the Inbox setup sheet (the sliders/gear button next to the status chips) or call the API.

### 1.2 Generate and activate a personal access token

**Option A — from Vyzu Inbox (recommended, automatic).**

1. Open the Inbox tab → tap the settings button next to the Rocket.Chat/Signal status chips.
2. In **Rocket.Chat personal access token**, keep or change the token name (default `Vyzu Inbox`).
3. If your Rocket.Chat account has 2FA enabled, enter the current code.
4. Tap **Generate token**.

Vyzu calls Rocket.Chat `POST /api/v1/users.generatePersonalAccessToken` with your username/password, verifies the minted token against `/api/v1/me`, writes `ROCKETCHAT_AUTH_TOKEN` and `ROCKETCHAT_USER_ID` into the root `.env`, switches the running API to token auth, and starts syncing — **no restart required**. The result card shows the saved values.

Equivalent HTTP endpoints (owner must be signed in). Sign in first:

```bash
TOKEN=$(curl -s -X POST http://localhost:4100/v1/auth/signin \
  -H 'Content-Type: application/json' \
  -d '{"email":"maya@vyzu.local","password":"VyzuDemo!2026"}' | python3 -c 'import sys,json;print(json.load(sys.stdin)["accessToken"])')
```

Generate + persist + activate:

```bash
curl -s -X POST http://localhost:4100/v1/inbox/integrations/rocketchat/personal-token \
  -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"tokenName":"Vyzu Inbox"}'
```

**Option B — paste an existing token.**

Create one in Rocket.Chat under **Avatar → My account → Personal Access Tokens → New token** (or via the API with `X-Auth-Token`/`X-User-Id` headers), then in the setup sheet's **Activate an existing Rocket.Chat token** card paste `ROCKETCHAT_AUTH_TOKEN` and `ROCKETCHAT_USER_ID` and tap **Verify & activate token**:

```bash
curl -s -X POST http://localhost:4100/v1/inbox/integrations/rocketchat/apply-token \
  -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"authToken":"<token>","userId":"<userId>"}'
```

or put them in `.env` manually and restart:

```dotenv
ROCKETCHAT_AUTH_TOKEN=<token>
ROCKETCHAT_USER_ID=<userId>
```

Token auth takes precedence over username/password. You may leave the username/password lines in place as a fallback or remove them; `ROCKETCHAT_AUTH_TOKEN` and `ROCKETCHAT_USER_ID` must always be set together.

### 1.3 Verify token auth and sync

```bash
npm run inbox:verify
```

Expected `auth: personal access token` and the token's user ID. Then tap **Sync now** in the setup sheet (or `POST /v1/inbox/integrations/sync`) and confirm Rocket.Chat conversations and messages appear under the Rocket.Chat source filter. Messages keep syncing automatically in the background every 20 seconds.

### 1.4 Send / receive check

- Incoming: have someone send you a Rocket.Chat DM or group message — it appears in Inbox within ~20 s (or immediately after **Sync now**).
- Outgoing: open a Rocket.Chat conversation in Inbox and send a message; it is posted via `chat.postMessage` and should appear in Rocket.Chat.

---

## Part 2 — Signal (signal-cli-rest-api)

Vyzu talks to a running **signal-cli-rest-api** instance; it does not bundle signal-cli itself.

### 2.1 Start signal-cli-rest-api

**Docker (any machine — local or remote):**

```bash
mkdir -p "$HOME/.local/share/signal-api"
docker run -d --name signal-api --restart=always -p 8080:8080 \
  -v "$HOME/.local/share/signal-api:/home/.local/share/signal-cli" \
  -e 'MODE=native' \
  -e 'JSON_RPC_RECEIVE_MODE=manual' \
  bbernhard/signal-cli-rest-api
```

Notes:
- `MODE=native` or `normal` → Vyzu uses HTTP long-poll on `/v1/receive/{number}`.
- `MODE=json-rpc` or `json-rpc-native` → Vyzu uses the WebSocket `/v1/receive/{number}`. For json-rpc, `JSON_RPC_RECEIVE_MODE=manual` is recommended so messages stay queued while the API is restarting.
- The volume keeps the registered/linked number across container updates.
- On this machine Docker and Go are not installed. Install Docker Desktop or `brew install colima docker && colima start`, or run signal-cli-rest-api on another machine/server and point `SIGNAL_API_URL` at it (it must be reachable from the API host).
- Prefer binding the port to localhost or putting the REST API behind auth/TLS; anyone who can reach it can send Signal messages as your number.

### 2.2 Register or link your Signal number (manual, once)

Verify the container is up:

```bash
curl -s http://localhost:8080/v1/about
curl -s http://localhost:8080/v1/accounts
```

Then choose one:

**Link as a secondary device (keeps your phone as primary — easiest):**

Open this URL in a browser on the machine running the API:

```
http://localhost:8080/v1/qrcodelink?device_name=vyzu-inbox
```

In Signal on your phone: **Settings → Linked devices → +** and scan the QR code. The QR changes on each request. When done, `/v1/accounts` lists your number.

**Register a dedicated number (fresh number, no Signal app):**

```bash
# 1. Request a registration code (add {"captcha":"..."} or {"use_voice":true} if requested)
curl -s -X POST http://localhost:8080/v1/register/+15551234567 \
  -H 'Content-Type: application/json' -d '{}'
# 2. Verify with the SMS/voice code
curl -s -X POST http://localhost:8080/v1/register/+15551234567/verify/123-456 \
  -H 'Content-Type: application/json' -d '{}'
```

### 2.3 Configure Vyzu `.env`

Use the number in international `+` format that is registered/linked on the API:

```dotenv
SIGNAL_API_URL=http://localhost:8080
SIGNAL_NUMBER=+15551234567
# Optional: receiver reconnect delay (default 15000 ms)
SIGNAL_SYNC_INTERVAL_MS=15000
```

Restart the API.

### 2.4 Verify Signal

```bash
npm run inbox:verify
```

Expected:

```
✓ Signal REST API connected at http://localhost:8080
  number: +15551234567 (registered)
  mode: native
  accounts on API: 1
  groups: N
```

Or use **Test connections** in the Inbox setup sheet. Verification only reads `/v1/about`, `/v1/accounts` and `/v1/groups/{number}` — it sends nothing.

### 2.5 Live sync + DM and group support

- The API starts the Signal receiver automatically at boot; status shows `listening` in the setup sheet (`POST /v1/inbox/integrations/sync` starts it if it is not running).
- Incoming DMs become direct conversations; incoming groups become group conversations. Group names are refreshed from `/v1/groups/{number}` every 5 minutes.
- Outgoing: open a Signal DM or group in Inbox and send a message; Vyzu calls `POST /v2/send` with the recipient number or group id. Your own sent messages echoed back by Signal are deduplicated.
- Messages sent from your phone appear in Inbox; messages sent from Inbox appear in Signal.

---

## Part 3 — Verify both in the Inbox UI and API

1. Open **Inbox**. The status strip shows a chip for Rocket.Chat and Signal with tone + label (`connected · listening`, `connected · N rooms live`, `connecting`, `error`, `setup needed`).
2. Open the setup sheet → **Test connections**. Each connector reports either verified details (Rocket.Chat user, auth method, room count; Signal number, mode, groups, listening) or the exact error and fix.
3. **Sync now** forces an immediate Rocket.Chat sync and Signal group refresh; both continue in the background.
4. Use the source filter (All / Rocket.Chat / Signal / Unread) to confirm both platforms coexist in one Inbox; each thread has the matching source theme and send routing.

API endpoints (all require a Bearer access token; mutation/verify endpoints require the inbox owner):

| Method | Path | Purpose |
|---|---|---|
| `GET` | `/v1/inbox/integrations/status` | Configured state, live status, last sync/error, DB message counts (owner-only flag) |
| `POST` | `/v1/inbox/integrations/verify` | Active verification of both Rocket.Chat and Signal |
| `POST` | `/v1/inbox/integrations/sync` | Force sync/start for both |
| `POST` | `/v1/inbox/integrations/rocketchat/personal-token` | Mint (and by default verify + persist + activate) a Rocket.Chat PAT from username/password |
| `POST` | `/v1/inbox/integrations/rocketchat/apply-token` | Verify + persist + activate an existing Rocket.Chat PAT |

Message counts in the status endpoint are counted directly from the database (`rcm_*` / `sigm_*` ids), so they survive API restarts.

---

## Environment variable reference

| Variable | Required for | Notes |
|---|---|---|
| `INBOX_OWNER_EMAIL` | optional | Vyzu account that owns both integrations. Blank → oldest non-deleted user. |
| `ROCKETCHAT_URL` | Rocket.Chat | Workspace base URL, e.g. `https://chat.example.com` (no `/api/v1`). |
| `ROCKETCHAT_USER` | password login | Rocket.Chat username. Required with `ROCKETCHAT_PASSWORD`. |
| `ROCKETCHAT_PASSWORD` | password login | Rocket.Chat password. |
| `ROCKETCHAT_AUTH_TOKEN` | token auth | Personal access token. Required with `ROCKETCHAT_USER_ID`. Takes precedence over password login. |
| `ROCKETCHAT_USER_ID` | token auth | Rocket.Chat user `_id` for the token. |
| `ROCKETCHAT_SYNC_INTERVAL_MS` | optional | Poll interval, default `20000`. |
| `SIGNAL_API_URL` | Signal | Base URL of signal-cli-rest-api, e.g. `http://localhost:8080`. |
| `SIGNAL_NUMBER` | Signal | Registered/linked number in international `+` format. |
| `SIGNAL_SYNC_INTERVAL_MS` | optional | Receiver reconnect delay, default `15000`. |

## Troubleshooting

| Symptom | Fix |
|---|---|
| Rocket.Chat `unauthorized` / login failed | Check `ROCKETCHAT_URL` has no `/api/v1` suffix, and `ROCKETCHAT_USER` is the username (not email). Check token + userId belong together. |
| `signal-cli-rest-api is unreachable` | Container not running, wrong port, or `SIGNAL_API_URL` not reachable from the API host. Test `curl $SIGNAL_API_URL/v1/about`. |
| `+1••••••• is not registered or linked` | Link/register the number first (§2.2) and confirm it appears in `/v1/accounts`. `SIGNAL_NUMBER` must match exactly. |
| Signal status shows `error` / disconnects | Check container logs (`docker logs signal-api`). In `json-rpc` mode set `JSON_RPC_RECEIVE_MODE=manual`. Vyzu reconnects automatically using `SIGNAL_SYNC_INTERVAL_MS`. |
| Rocket.Chat token mint fails with 2FA error | Enter the current 2FA code in the setup sheet (or `twoFactorCode` in the API request). |
| `Only the inbox owner can …` | Sign in as the user matching `INBOX_OWNER_EMAIL` (or the oldest account when blank). |
| `.env` changed manually but status unchanged | Restart the API (`npm run dev`). Token activation from the Inbox is the only hot-reload path. |

## Security notes

- `.env` is written with mode `0600` when Vyzu persists Rocket.Chat credentials.
- Rocket.Chat personal access tokens and Signal linked-device credentials grant full account access — treat them as passwords and never commit `.env`.
- The Signal REST API itself has no authentication; keep it on localhost or behind a private network/auth proxy.
